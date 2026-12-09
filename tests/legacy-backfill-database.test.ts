import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
const enabled=process.env.BDAG_DATABASE_TEST==='1';
test('legacy backfill is atomic, restartable and cannot advance the current reward index',{skip:!enabled},async()=>{
 process.env.DB_SCHEMA='legacy_backfill_'+randomBytes(6).toString('hex');
 const {sequelize,IndexerState,StakingActivity}=await import('../src/models/index.model');
 const {persistLegacyEventRange,legacyCursorKey}=await import('../src/indexing/canonical-range.persistence');
 const hash='0x'+'ab'.repeat(32),wallet='0x'+'11'.repeat(20);
 try {
  assert.equal(typeof persistLegacyEventRange,'function');
  await sequelize.createSchema(process.env.DB_SCHEMA);await sequelize.sync();
  await IndexerState.create({key:'last_indexed_block',lastBlock:500});
  const range={fromBlock:0,toBlock:49,activationBlock:100,tailBefore:hash,tailAfter:hash,blocks:[{number:10,hash}],observations:[{blockNumber:10,blockHash:hash}],activities:[
   {txHash:hash,logIndex:0,blockNumber:10,timestamp:new Date(1000),eventType:'Staked',stakerAddress:wallet,poolAddress:wallet,amount:'1',rawAmount:'1000000000000000000',contractVersion:'v1'}]};
  await persistLegacyEventRange(range);await persistLegacyEventRange(range);
  assert.equal(await StakingActivity.count(),1);
  assert.equal((await IndexerState.findByPk(legacyCursorKey(100)))?.lastBlock,49);
  assert.equal((await IndexerState.findByPk('last_indexed_block'))?.lastBlock,500);
  await assert.rejects(persistLegacyEventRange({...range,fromBlock:60,toBlock:69,blocks:[],observations:[],activities:[]}),/gap/i);
  await assert.rejects(persistLegacyEventRange({...range,fromBlock:50,toBlock:59,blocks:[{number:55,hash}],observations:[{blockNumber:55,blockHash:hash}],activities:[{...range.activities[0],txHash:'0x'+'cd'.repeat(32),blockNumber:55,amount:null}]}));
  assert.equal((await IndexerState.findByPk(legacyCursorKey(100)))?.lastBlock,49);
  assert.equal(await StakingActivity.count(),1);
 }finally{await sequelize.close();}
});
