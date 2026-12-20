import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

interface RecordEntry {
  account: string;
  cid: string;
  due: number;
  attempts: number;
}
const delays = [60_000, 300_000, 1_800_000];
const valid = (cid: string) => /^[a-zA-Z0-9_:-]{6,160}$/.test(cid);

/** Per-instance outbox. Leases are process-local; persisted deadlines survive restarts. */
export class RobinCleanup {
  private readonly records = new Map<string, RecordEntry>();
  private readonly busy = new Set<string>();
  private readonly retiring = new Set<string>();
  private readonly file: string;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private blocked = false;
  private lastSuccess?: number;
  private uncertain = 0;
  private cancelledUnknown = 0;
  private lastUncertain = 0;

  private noteUncertain() {
    this.uncertain++;
    this.lastUncertain = Math.max(Date.now(), this.lastUncertain + 1);
  }

  acknowledge(lastSeen: unknown) {
    // A stale panel must never dismiss a newer warning or change queued deletions.
    if (this.uncertain && lastSeen === this.lastUncertain) this.uncertain = this.cancelledUnknown = 0;
  }
  private running?: Promise<void>;
  private readonly clients=new Set<(cid:string)=>void>();

  attach(invalidate:(cid:string)=>void) {
    this.stopped=false;
    this.arm();
    this.clients.add(invalidate);
    return ()=>{this.clients.delete(invalidate);return this.clients.size===0;};
  }

  get active() {return this.clients.size>0;}

  constructor(private readonly dir: string, private readonly remove: (account: string, cid: string) => Promise<void>,
    private readonly invalidate: (cid: string) => void) {
    this.file = join(dir,'robin-cleanup.json');
    if (!existsSync(this.file)) return;
    try {
      const state = JSON.parse(readFileSync(this.file,'utf8'));
      if (state.version !== 1 || !Array.isArray(state.records)) throw Error();
      for (const r of state.records) {
        if (!r || typeof r.cid !== 'string' || !valid(r.cid) || typeof r.account !== 'string' || !r.account
          || !Number.isSafeInteger(r.due) || !Number.isSafeInteger(r.attempts) || r.attempts < 0) throw Error();
        if (this.records.has(r.cid)) throw Error();
        this.records.set(r.cid, {account:r.account,cid:r.cid,due:r.due,attempts:r.attempts});
      }
      if (Number.isSafeInteger(state.lastSuccess)) this.lastSuccess = state.lastSuccess;
      this.arm();
    } catch { this.records.clear(); this.blocked = true; }
  }

  private persist() {
    if (this.blocked) throw Error('Robin cleanup storage unavailable');
    try {
      mkdirSync(this.dir,{recursive:true,mode:0o700});
      const temp = `${this.file}.${randomUUID()}.tmp`;
      writeFileSync(temp, JSON.stringify({version:1,records:[...this.records.values()],lastSuccess:this.lastSuccess}),
        {mode:0o600,flag:'wx'});
      renameSync(temp,this.file);
    } catch {
      this.blocked = true;
      throw Error('Robin cleanup storage unavailable');
    }
  }

  status(account?: string) {
    const rows = [...this.records.values()].filter(r=>!account || r.account===account);
    return {pending:rows.length, failed:rows.filter(r=>r.attempts>0).length,
      lastSuccess:this.lastSuccess, blocked:this.blocked, uncertain:this.uncertain,
      cancelledUnknown:this.cancelledUnknown,
      lastUncertain:this.uncertain ? this.lastUncertain : undefined};
  }

  owns(account: string, cid: string) {
    const r = this.records.get(cid);
    return r?.account === account && r.due > Date.now() && !this.busy.has(cid) && !this.retiring.has(cid) && r.attempts === 0;
  }

  lease(account: string, minutes: number, previous?: string) {
    if (!account || this.stopped || (previous && !this.owns(account,previous))) throw Error('Robin conversation unavailable');
    this.persist();
    let cid = previous;
    let conflict = false;
    let closed = false;
    if (cid) this.busy.add(cid);
    const observe = (value: string) => {
      if (closed || conflict || value===cid) return;
      if (cid || !valid(value) || this.records.has(value)) {
        conflict = true;
        this.noteUncertain();
        if (cid && !previous) {
          this.records.delete(cid);
          this.persist();
        }
        throw Error('Conflicting Robin conversation identity');
      }
      cid=value;
      this.busy.add(cid);
      this.records.set(cid,{account,cid,due:Date.now()+minutes*60_000,attempts:0});
      this.persist();
    };
    return { observe, get conflict() { return conflict; }, finish: (possiblyCreated = true, cancelled = false) => {
      if (closed) return;
      closed=true;
      if (!cid) {
        if (!conflict && possiblyCreated) {
          if (cancelled) this.cancelledUnknown++;
          this.noteUncertain();
        }
        return;
      }
      this.busy.delete(cid);
      const r=this.records.get(cid);
      const retire=this.retiring.delete(cid);
      if (r) r.due=Date.now()+(retire || this.stopped ? 0 : minutes*60_000);
      try { this.persist(); } catch { /* surfaced by status; never replay a completed request */ }
      if (this.stopped) void this.drain();
      else this.arm();
    }};
  }

  retire(cid: string) {
    const r=this.records.get(cid);
    if (!r || r.attempts) return;
    if (this.busy.has(cid)) this.retiring.add(cid);
    else {
      r.due=Date.now();
      try { this.persist(); } catch { /* status reports the failure */ }
      this.arm();
    }
  }

  private arm() {
    clearTimeout(this.timer);
    if (this.stopped || this.running) return;
    let next=Infinity;
    for (const r of this.records.values()) {
      if (!this.busy.has(r.cid) && r.attempts<=delays.length) next=Math.min(next,r.due);
    }
    if (isFinite(next)) this.timer=setTimeout(()=>void this.drain(), Math.max(0,Math.min(2_147_483_647,next-Date.now()))).unref();
  }

  async drain() {
    if (this.running) return this.running;
    this.running=Promise.resolve().then(async()=>{
      for (const r of [...this.records.values()]) {
        if (this.busy.has(r.cid) || r.due>Date.now() || r.attempts>delays.length || !this.records.has(r.cid)) continue;
        this.busy.add(r.cid);
        try {
          this.invalidate(r.cid);
          for(const invalidate of this.clients) invalidate(r.cid);
          await this.remove(r.account,r.cid);
          this.records.delete(r.cid);
          this.lastSuccess=Date.now();
        } catch (error) {
          if (error instanceof MissingCleanupAccount) r.attempts=delays.length;
          r.due=Date.now()+(delays[r.attempts++] ?? 0);
        } finally {
          this.busy.delete(r.cid);
          this.retiring.delete(r.cid);
          try { this.persist(); } catch { /* block future leases */ }
        }
      }
    }).finally(()=>{this.running=undefined; this.arm();});
    return this.running;
  }

  async retry(account?: string) {
    for (const r of this.records.values()) {
      if ((account ? account===r.account : r.attempts>0) && !this.busy.has(r.cid)) {
        r.attempts=0;
        r.due=Date.now();
      }
    }
    await this.drain();
    return this.status(account);
  }

  async stop() {
    this.stopped=true;
    clearTimeout(this.timer);
    for (const r of this.records.values()) if (!r.attempts) r.due=Date.now();
    if (!this.records.size) return;
    try { this.persist(); } catch { /* still attempt removal */ }
    await this.drain();
  }
}

export class MissingCleanupAccount extends Error {}
