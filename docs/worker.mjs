import {compare,pause} from './study.mjs';
import {parseTrace} from './trace.mjs';

self.onmessage=({data})=>{
  try {
    const result=compare(parseTrace(data.csv),data.config,data.speed);
    for(const policy of ['whole','chunked']) {
      const run=result[policy];
      for(const row of run.rows) row.pause=pause(row,run.steps);
      delete run.steps;
    }
    self.postMessage({result});
  } catch(error) { self.postMessage({error:error.message}); }
};
