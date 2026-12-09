import test from 'node:test';
import assert from 'node:assert/strict';
import { Op } from 'sequelize';

test('legacy history includes post-activation exits but excludes V2 activity on the same chain', async () => {
  process.env.DB_NAME='isolated-unit-test';
  process.env.DB_USER='unused';
  process.env.DB_PASS='unused';
  process.env.DB_HOST='127.0.0.1';
  process.env.DB_PORT='1';
  const {default:StakingActivity}=await import('../src/models/stakingActivity.model');
  const {GovernanceRepository}=await import('../src/repositories/governance.repository');
  const rows=[
    {contractVersion:'v1',blockNumber:50,eventType:'Staked'},
    {contractVersion:'v1',blockNumber:150,eventType:'Unstaked'},
    {contractVersion:'v1',blockNumber:180,eventType:'StakeClaimed'},
    {contractVersion:'v2',blockNumber:160,eventType:'Staked'},
  ];
  const original=StakingActivity.findAll;
  StakingActivity.findAll=async(options)=>{
    const where=options?.where as Record<string,unknown>;
    const cutoff=where.blockNumber as Record<symbol,number>|undefined;
    return rows.filter(row=>(!where.contractVersion||row.contractVersion===where.contractVersion)
      && (!cutoff||row.blockNumber<=cutoff[Op.lte])) as unknown as Awaited<ReturnType<typeof original>>;
  };
  try {
    const result=await new GovernanceRepository().legacyActivity('0x0000000000000000000000000000000000000011','v1');
    assert.deepEqual(result.map(row=>row.eventType),['Staked','Unstaked','StakeClaimed']);
  } finally {StakingActivity.findAll=original;}
});
