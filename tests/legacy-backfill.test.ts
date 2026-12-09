import test from 'node:test';
import assert from 'node:assert/strict';
import * as validation from '../src/indexing/canonical-range.validation';
const hash='0x'+'ab'.repeat(32),other='0x'+'cd'.repeat(32);
test('legacy event-only backfill rejects range escape, mixed-fork events and moving tails',()=>{
 const validate=(validation as unknown as {assertLegacyBackfillRange:(value:unknown)=>void}).assertLegacyBackfillRange;
 assert.equal(typeof validate,'function');
 const range={fromBlock:0,toBlock:49,activationBlock:100,tailBefore:hash,tailAfter:hash,
  blocks:[{number:10,hash}],observations:[{blockNumber:10,blockHash:hash}],activities:[{blockNumber:10,contractVersion:'v1'}]};
 validate(range);validate({...range,blocks:[],observations:[],activities:[]});
 assert.throws(()=>validate({...range,toBlock:100}),/range/i);
 assert.throws(()=>validate({...range,tailAfter:other}),/tail/i);
 assert.throws(()=>validate({...range,observations:[{blockNumber:10,blockHash:other}]}),/canonical/i);
 assert.throws(()=>validate({...range,activities:[{blockNumber:10,contractVersion:'v2'}]}),/legacy/i);
 assert.throws(()=>validate({...range,activities:[{blockNumber:55,contractVersion:'v1'}]}),/legacy/i);
});
