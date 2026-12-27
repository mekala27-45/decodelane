import {parseSteps, calibrate} from './calibration.mjs';

const $ = id=>document.getElementById(id);
const display = x=>Number(x.toPrecision(4)).toString();

export function setupCalibration(replay){
  let version=0, fit=null, source;
  const dialog=$('calibration');
  const message=$('fitMessage');
  const results=$('fitResults');

  function clear(){
    version++;
    fit=null;
    results.hidden=true;
    message.classList.remove('error');
    message.textContent='Select a file or try the example.';
  }

  async function estimate(sample){
    clear();
    const serial=version;
    message.textContent='Fitting the timing model…';
    try {
      let csv;
      if(sample){
        $('steps').value='';
        const response=await fetch('data/steps.csv');
        if(!response.ok) throw new Error('Could not load example steps.');
        csv=await response.text();
      }else{
        const file=$('steps').files[0];
        if(!file){ clear(); return; }
        if(file.size>256*1024) throw new Error('Use a file of 256 KiB or smaller.');
        csv=await file.text();
      }
      if(serial!==version) return;
      fit=calibrate(parseSteps(csv));
      const {settings,trainCount,testCount,maeMs,p95ErrorMs,biasMs,baselineMaeMs}=fit;
      source=sample?'Synthetic example':'Local measurements';
      message.textContent=`${source} · ${trainCount} steps for fitting · ${testCount} for testing`;
      const values=[
        [settings.baseMs,'ms overhead'],
        [settings.prefillRate,'prompt tokens/ms'],
        [settings.decodeMs,'ms per stream']
      ];
      $('estimates').replaceChildren(...values.map(([value,label])=>{
        const box=document.createElement('div');
        const number=document.createElement('b');
        number.textContent=display(value);
        box.append(number,label);
        return box;
      }));
      $('fitError').textContent=`Mean absolute error was ${display(maeMs)} ms with fitted costs and ${display(baselineMaeMs)} ms with the defaults. The 95th percentile of absolute error was ${display(p95ErrorMs)} ms. Average prediction minus observation was ${display(biasMs)} ms.`;
      $('fitNote').textContent=maeMs>=baselineMaeMs
        ? 'The fit did not improve mean absolute error. Consider keeping the defaults.'
        : sample ? 'These steps are synthetic. Applying the fit changes only this replay.'
        : 'A lower step error on this sample does not establish end-to-end accuracy.';
      results.hidden=false;
    } catch(error) {
      if(serial!==version) return;
      fit=null;
      message.classList.add('error');
      message.textContent=error.message;
    }
  }

  $('fit').onclick=()=>{
    clear();
    $('steps').value='';
    dialog.showModal();
  };
  dialog.onclose=clear;
  $('sample').onclick=()=>estimate(true);
  $('steps').onchange=()=>estimate(false);
  $('accept').onclick=()=>{
    if(!fit) return;
    for(const [name,value] of Object.entries(fit.settings)) $(name).value=String(value);
    $('fitStatus').textContent=source+' applied. Reset to restore defaults.';
    dialog.close();
    replay();
  };
}
