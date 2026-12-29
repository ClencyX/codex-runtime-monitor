import {parentPort,workerData} from 'node:worker_threads';
import {writeArchive} from './quota-archive.mjs';

if(workerData.save){
 const {dir,data,at,automatic}=workerData;
 parentPort.postMessage(writeArchive(dir,data,at,automatic));
}else{
 const {QuotaHistory}=await import('./quota-history.mjs');
 const history=new QuotaHistory(workerData.dir,workerData.data);
 workerData.data.clear();
 parentPort.postMessage({loaded:history.loaded,rejected:history.rejected});
 parentPort.on('message',msg=>{
  if(msg.record)history.append(msg.record,msg.boundary);
  else parentPort.postMessage({id:msg.id,result:history.page(msg)});
 });
}
