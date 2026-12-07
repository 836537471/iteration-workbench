import test from 'node:test';
import assert from 'node:assert/strict';
import {isIterationVersion, iterationVersion, upcomingIterations, listIterations} from '../lib/iterations.mjs';

test('iteration discovery uses exact SOM dates, handles year boundaries, and chooses the nearest two actual delivery dates',()=>{
 const labels=['SOM-20261221','SOM-20261209','SOM-20261123','SOM-20261109','SOM-20261026','SCM-20261103','SOM-20261123','SOM-20260230'];
 assert.deepEqual(upcomingIterations(labels,Date.parse('2026-11-03T02:00:00Z')),['20261109','20261123']);
 assert.deepEqual(upcomingIterations(labels,Date.parse('2026-11-10T02:00:00Z')),['20261123','20261209']);
 assert.deepEqual(upcomingIterations(['SOM-20261221','SOM-20270104','SOM-20270118'],Date.parse('2026-12-21T10:00:00Z')),['20261221','20270104']);
 assert.equal(iterationVersion('som-20261123'),null);assert.equal(iterationVersion('SCM-20261123'),null);
 assert.equal(isIterationVersion('20260229'),false);assert.equal(isIterationVersion('20280229'),true);
 assert.equal(isIterationVersion('20261301'),false);
});

test('iteration summaries count requirements within each version and retain historical versions',()=>{
 assert.deepEqual(listIterations([{version:'20261109',category:'completed'},{version:'20261123',category:'unverified'},{version:'20261123',category:'completed'}]),[
  {version:'20261123',name:'SOM-20261123',requirements:2,completed:1},{version:'20261109',name:'SOM-20261109',requirements:1,completed:1}]);
});
