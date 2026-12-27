import {test} from 'node:test';
import assert from 'node:assert/strict';
import {defaults} from '../docs/engine.mjs';
import {gapBound,budgets} from '../docs/study.mjs';

test('pause ceiling allows mixed and pure decode steps',()=>{
  assert.equal(gapBound(defaults),9.5);
  assert.equal(gapBound({...defaults,chunk:1024}),37.5);
  assert.equal(gapBound({...defaults,chunk:1024,prefillRate:16}),69.5);
  assert.equal(gapBound({...defaults,chunk:1}),6);
  for(const chunk of budgets){
    assert.equal(gapBound({...defaults,chunk,slots:1}),2.5);
  }
});
