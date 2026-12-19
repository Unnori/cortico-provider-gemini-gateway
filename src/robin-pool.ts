import type { ClientHttp2Session } from 'node:http2';
import type { Http2Connector } from './http.ts';
import { markSharedHttp2Session } from './robin-grpc.ts';

type Slot = { session: ClientHttp2Session; refs: number; timer?: NodeJS.Timeout };

export class RobinPool {
  private readonly slots = new Map<string, Slot>();
  private stopped=false;

  borrow(key: string, connect: Http2Connector) {
    let slot: Slot | undefined;
    let reused=false;
    const connector: Http2Connector=async(origin,opts)=>{
      opts?.signal?.throwIfAborted();
      if (this.stopped) throw Error('Robin pool closed');
      const prior=this.slots.get(key);
      if (prior && !prior.session.destroyed && !prior.session.closed) {
        reused=true;
        slot=prior;
        clearTimeout(slot.timer);
      } else {
        const session=await connect(origin,opts);
        if (this.stopped || opts?.signal?.aborted) {
          session.close();
          throw Error('Robin connection cancelled');
        }
        markSharedHttp2Session(session);
        slot={session,refs:0};
        const drop=()=>{
          if (this.slots.get(key)?.session===session) this.slots.delete(key);
          if (!session.closed && !session.destroyed) session.close();
        };
        session.once('goaway',drop);
        session.once('close',drop);
        session.on('error',drop);
        this.slots.set(key,slot);
      }
      slot.refs++;
      return slot.session;
    };
    return {connector, reused:()=>reused, discard:()=>{
      if (slot) this.evict(key,slot);
    },release:()=>{
      const item=slot;
      slot=undefined;
      if (!item || --item.refs) return;
      if (this.stopped || this.slots.get(key)!==item) {item.session.close(); return;}
      this.slots.delete(key);
      this.slots.set(key,item);
      item.timer=setTimeout(()=>this.evict(key,item),45_000).unref();
      const idle=[...this.slots].filter(([,s])=>!s.refs);
      for(const [k,s] of idle.slice(0,-8)) this.evict(k,s);
    }};
  }

  private evict(key: string, slot: Slot) {
    clearTimeout(slot.timer);
    if (this.slots.get(key)===slot) this.slots.delete(key);
    slot.session.close();
  }
  stop() {
    this.stopped=true;
    for (const [key,slot] of this.slots) this.evict(key,slot);
  }
}
