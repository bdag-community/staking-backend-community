import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import * as policy from '../src/middlewares/origin-policy';

test('one-proxy opt-in uses only the immediate proxy supplied address, not earlier spoofed XFF entries',async()=>{
  const value=(policy as unknown as {trustedProxyHops:(input:string|undefined)=>false|1}).trustedProxyHops;
  assert.equal(typeof value,'function');
  assert.equal(value(undefined),false);
  assert.equal(value('false'),false);
  assert.throws(()=>value('2'),/proxy/i);
  const app=express();app.set('trust proxy',value('1'));
  app.get('/',(req,res)=>res.json({ip:req.ip}));
  const server=createServer(app);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const response=await fetch(`http://127.0.0.1:${address.port}`,{headers:{'X-Forwarded-For':'203.0.113.99, 198.51.100.42'}});
    assert.deepEqual(await response.json(),{ip:'198.51.100.42'});
    app.set('trust proxy',value(undefined));
    const direct=await fetch(`http://127.0.0.1:${address.port}`,{headers:{'X-Forwarded-For':'203.0.113.99'}});
    assert.deepEqual(await direct.json(),{ip:'127.0.0.1'});
  } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});
