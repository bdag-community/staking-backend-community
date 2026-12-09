import test from 'node:test';
import assert from 'node:assert/strict';

test('Mainnet portfolio claimed totals exclude Legacy repayments and principal matching',async()=>{
  process.env.NETWORK_ID='1404';
  process.env.STAKING_CONTRACT_ADDRESS='0x1000000000000000000000000000000000000020';
  process.env.STAKING_CONTRACTS_JSON=JSON.stringify([
    {kind:'staking',version:'v1',address:'0x0000000000000000000000000000000000000011',fromBlock:0},
    {kind:'staking',version:'staking-v2',address:process.env.STAKING_CONTRACT_ADDRESS,fromBlock:100},
  ]);
  const {default:repository}=await import('../src/repositories/staking.repository');
  const {default:StakingActivity}=await import('../src/models/stakingActivity.model');
  const {default:config}=await import('../src/config/app.config');
  const sequelize=StakingActivity.sequelize!;
  const original=sequelize.query;
  const rows=[
    {contractVersion:'v1',eventType:'Unstaked',rawAmount:'100',unbondingPayoutRaw:'100'},
    {contractVersion:'staking-v2',eventType:'StakeClaimed',rawAmount:'5',unbondingPayoutRaw:'0'},
    {contractVersion:'v1',eventType:'StakeClaimed',rawAmount:'105',unbondingPayoutRaw:'100'},
  ];
  sequelize.query=(async(sql:string,options:{replacements?:{contractVersions?:string[]}})=>{
    const versions=options.replacements?.contractVersions;
    return rows.filter(row=>!sql.includes('"contractVersion" IN (:contractVersions)')||versions?.includes(row.contractVersion));
  }) as typeof original;
  try {
    assert.deepEqual(await repository.getClaimedTotals('0x0000000000000000000000000000000000000022'),{
      totalClaimedRaw:'5',rewardsClaimedRaw:'5',stakedFundsReclaimedRaw:'0',
    });
    config.STAKING_CONTRACT_ADDRESS='0x0000000000000000000000000000000000000033';
    await assert.rejects(repository.getClaimedTotals('0x0000000000000000000000000000000000000022'),/active.*staking/i);
    config.NETWORK_ID='1043';
    assert.equal((await repository.getClaimedTotals('0x0000000000000000000000000000000000000022')).totalClaimedRaw,'110');
  } finally {sequelize.query=original;}
});
