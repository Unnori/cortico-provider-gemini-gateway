import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { RobinCleanup } from '../src/robin-cleanup.ts';
import { RobinPool } from '../src/robin-pool.ts';
import { buildProcessQueryWire } from '../src/robin-grpc.ts';
import { configuration, presetEntryPatch, ROBIN_DEFAULT_BASE_URL } from '../src/options.ts';

const dirs:string[]=[];
function temp(){
  const dir=mkdtempSync(join(tmpdir(),'gateway040-'));
  dirs.push(dir);
  return dir;
}
afterEach(()=>{
  vi.useRealTimers();
  for(const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true});
});

it('distinguishes a new preset from all three legacy privacy states',()=>{
  const config=(options: Record<string,unknown>)=>configuration({
    kind:'gemini-gateway',baseUrl:ROBIN_DEFAULT_BASE_URL,options:{protocol:'robin',...options},
  });
  expect(config(presetEntryPatch('robin',ROBIN_DEFAULT_BASE_URL).options)).toMatchObject({
    robinSessionMode:'fast',robinIdleMinutes:10,temporaryChat:false,robinPool:true,robinGzip:false,
  });
  expect(config({}).robinSessionMode).toBe('compatible');
  expect(config({temporaryChat:true}).robinSessionMode).toBe('compatible');
  expect(config({temporaryChat:false}).robinSessionMode).toBeUndefined();
  expect(config({temporaryChat:false,robinSessionMode:'native'}).temporaryChat).toBe(true);
  for(const value of [0,6,61,'10']) expect(()=>config({robinIdleMinutes:value})).toThrow();
});

it('compresses only the large gRPC frame, retaining all protobuf bytes',()=>{
  const opts={model:'gemini-helium',userText:'a'.repeat(32768),clientInstanceId:'fixed'};
  const frames=(data:Buffer)=>{
    const out:Buffer[]=[];
    while(data.length){
      const length=data.readUInt32BE(1);
      out.push(data.subarray(0,5+length));
      data=data.subarray(5+length);
    }
    return out;
  };
  const zipped=frames(buildProcessQueryWire({...opts,gzip:true}));
  expect(zipped.map(f=>f[0])).toEqual([1,1,0]);
  expect(gunzipSync(zipped[1].subarray(5))).toEqual(frames(buildProcessQueryWire(opts))[1].subarray(5));
});

it('persists before completion, excludes active turns, and resumes the final idle deadline',async()=>{
  vi.useFakeTimers();
  const dir=temp(), remove=vi.fn(async()=>{}), forget=vi.fn();
  const q=new RobinCleanup(dir,remove,forget);
  const lease=q.lease('original',5);
  lease.observe('test_001');
  expect(JSON.parse(readFileSync(join(dir,'robin-cleanup.json'),'utf8')).records).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(360000);
  await q.retry('original');
  expect(remove).not.toHaveBeenCalled();
  lease.finish();
  expect(q.owns('other','test_001')).toBe(false);
  const now=Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now);
  const resumed=new RobinCleanup(dir,remove,forget);
  await vi.advanceTimersByTimeAsync(299999);
  expect(remove).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(remove).toHaveBeenCalledWith('original','test_001');
  expect(forget.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
  expect(resumed.status().pending).toBe(0);
});

it('fails closed on conflicting conversation identity',async()=>{
  const remove=vi.fn(async()=>{});
  const q=new RobinCleanup(temp(),remove,()=>{});
  const lease=q.lease('one',10);
  lease.observe('test_001');
  expect(()=>lease.observe('test_002')).toThrow();
  lease.finish();
  await q.stop();
  expect(remove).not.toHaveBeenCalled();
  expect(q.status().uncertain).toBe(1);
});

it('distinguishes sent cancellations and ignores stale frames after finish',async()=>{
  const remove=vi.fn(async()=>{});
  const q=new RobinCleanup(temp(),remove,()=>{});
  q.lease('a',10).finish(false,true);
  const sent=q.lease('a',10);
  sent.finish(true,true);
  sent.observe('c_late_01');
  const stale=q.status().lastUncertain;
  q.lease('a',10).finish(true);
  q.acknowledge(stale);
  expect(q.status()).toMatchObject({pending:0,uncertain:2,cancelledUnknown:1});
  q.acknowledge(q.status().lastUncertain);
  expect(q.status()).toMatchObject({uncertain:0,cancelledUnknown:0});
  await q.stop();
  expect(remove).not.toHaveBeenCalled();
});

it('acknowledges only the displayed uncertainty without touching failed deletions',async()=>{
  vi.useFakeTimers();
  const remove=vi.fn(async()=>{throw Error('offline');});
  const q=new RobinCleanup(temp(),remove,()=>{});
  const known=q.lease('a',10);
  known.observe('test_005');
  known.finish();
  await q.retry('a');
  q.lease('a',10).finish(false);
  expect(q.status()).toMatchObject({pending:1,failed:1,uncertain:0});
  q.lease('a',10).finish(true);
  const first=q.status().lastUncertain;
  q.lease('a',10).finish(true);
  q.acknowledge(first);
  expect(q.status().uncertain).toBe(2);
  q.acknowledge(q.status().lastUncertain);
  expect(q.status()).toMatchObject({pending:1,failed:1,uncertain:0});
  expect(remove).toHaveBeenCalledTimes(1);
  q.lease('a',10).finish(true);
  expect(q.status().uncertain).toBe(1);
  await q.stop();
});

it('keeps unreadable cleanup state blocked even after acknowledgement',()=>{
  const dir=temp();
  writeFileSync(join(dir,'robin-cleanup.json'),'{');
  const q=new RobinCleanup(dir,async()=>{},()=>{});
  q.acknowledge(undefined);
  expect(q.status()).toMatchObject({blocked:true,uncertain:0});
  expect(()=>q.lease('a',10)).toThrow(/storage/);
});

it('backs off at 1/5/30 minutes and requires manual retry after exhaustion',async()=>{
  vi.useFakeTimers();
  const remove=vi.fn(async()=>{throw Error();});
  const q=new RobinCleanup(temp(),remove,()=>{});
  const lease=q.lease('one',5);
  lease.observe('test_003');
  q.retire('test_003');
  lease.finish();
  await q.drain();
  for(const minutes of [1,5,30]) await vi.advanceTimersByTimeAsync(minutes*60000);
  await vi.advanceTimersByTimeAsync(3600000);
  expect(remove).toHaveBeenCalledTimes(4);
  expect(q.status().failed).toBe(1);
  remove.mockResolvedValueOnce(undefined as never);
  expect((await q.retry()).pending).toBe(0);
});

it('isolates pool keys, drains GOAWAY and only evicts idle sessions',async()=>{
  vi.useFakeTimers();
  const pool=new RobinPool();
  const connect=vi.fn(async()=>Object.assign(new EventEmitter(),{close:vi.fn()}) as never);
  const get=async(key:string)=>{
    const handle=pool.borrow(key,connect);
    const session=await handle.connector('https://gateway.test');
    return {session,...handle};
  };
  const a=await get('a'), b=await get('b'), shared=await get('a');
  expect(shared.session).toBe(a.session);
  expect(b.session).not.toBe(a.session);
  shared.release();
  b.release();
  await vi.advanceTimersByTimeAsync(45000);
  expect(b.session.close).toHaveBeenCalled();
  expect(a.session.close).not.toHaveBeenCalled();
  a.session.emit('goaway');
  const next=await get('a');
  expect(next.session).not.toBe(a.session);
  next.release();
  a.release();
  pool.stop();
});
