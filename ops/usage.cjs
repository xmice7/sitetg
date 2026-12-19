const path=require('node:path');
const fs=require('node:fs');
const firstStart=Date.parse('2026-12-19T02:09:30Z');
const day=86400000;

async function measure({api,account},start,end){
  const from=new Date(start).toISOString().replace('.000Z','Z');
  const to=new Date(end).toISOString().replace('.000Z','Z');
  const args='limit:50,filter:{datetime_geq:"'+from+'",datetime_lt:"'+to+'"}';
  const query=`{viewer{accounts(filter:{accountTag:"${account}"}){
    workersInvocationsAdaptive(${args}){dimensions{eventType}sum{requests errors subrequests}}
    kvOperationsAdaptiveGroups(${args}){dimensions{actionType}sum{requests}}
    queueMessageOperationsAdaptiveGroups(${args}){dimensions{actionType}sum{billableOperations}}
    d1AnalyticsAdaptiveGroups(${args}){sum{rowsRead rowsWritten}}
  }}}`;
  const reply=await api('graphql',{query});
  const data=reply.data.viewer.accounts[0];
  const sum=(items,field)=>items.reduce((total,item)=>total+item.sum[field],0);
  const values={
    workerRuns:sum(data.workersInvocationsAdaptive,'requests'),
    workerErrors:sum(data.workersInvocationsAdaptive,'errors'),
    queueOperations:sum(data.queueMessageOperationsAdaptiveGroups,'billableOperations'),
    d1Reads:sum(data.d1AnalyticsAdaptiveGroups,'rowsRead'),
    d1Writes:sum(data.d1AnalyticsAdaptiveGroups,'rowsWritten'),
    kv:Object.fromEntries(data.kvOperationsAdaptiveGroups.map(x=>[x.dimensions.actionType,x.sum.requests]))
  };
  return {from,to,scope:'Cloudflare account',values,data};
}
async function report(client,folder,now=Date.now()){
  const end=Math.floor((now-15*60000)/60000)*60000;
  const first=path.join(folder,'first-24h.json');
  if(end>=firstStart+day && !fs.existsSync(first)){
    const result=await measure(client,firstStart,firstStart+day);
    fs.writeFileSync(first,JSON.stringify(result,null,2),{flag:'wx'});
  }
  const result=await measure(client,Math.max(firstStart,end-day),end);
  fs.writeFileSync(path.join(folder,'usage.json'),JSON.stringify(result,null,2));
  return {from:result.from,to:result.to,...result.values};
}
module.exports={report};
