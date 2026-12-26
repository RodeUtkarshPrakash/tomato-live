import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { dispatchOne } from '../src/dispatch.js';
const db=new DatabaseSync(workerData.path);
db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
const gate=new Int32Array(workerData.gate);
parentPort.postMessage({ready:true});
Atomics.wait(gate,0,0);
try{
  for(const id of workerData.ids)dispatchOne(db,id,{retryMs:1000});
  parentPort.postMessage({done:true});
}catch(error){parentPort.postMessage({error:error.message});}
finally{db.close();}
