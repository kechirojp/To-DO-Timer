import test from 'node:test';
import assert from 'node:assert/strict';
import {dateForPreset, composeDue, dueSortKey, splitDue} from '../ui/task-due.mjs';

test('optional deadline presets use local calendar days across a month boundary', () => {
  const now = new Date(2026, 10, 30, 18);
  assert.equal(dateForPreset('none', now), '');
  assert.equal(dateForPreset('today', now), '2026-11-30');
  assert.equal(dateForPreset('tomorrow', now), '2026-12-01');
});

test('date-only deadlines keep the selected date and no time', () => {
  assert.equal(composeDue('2026-12-15', ''), '2026-12-15');
  assert.deepEqual(splitDue('2026-12-15'), {date:'2026-12-15', time:''});
  assert.equal(composeDue('', '13:15'), '');
  assert.throws(()=>composeDue('2026-02-30',''), RangeError);
});

test('existing timed deadlines preserve their exact timestamp when edited without date or time changes', () => {
  const previous='2026-11-30T12:34:56.000Z';
  const {date,time}=splitDue(previous);
  assert.equal(composeDue(date,time,previous),previous);
  assert.equal(new Date(composeDue('2026-12-15','08:45')).getHours(),8);
});

test('task deadlines sort by local day and place unset deadlines last', () => {
  const time=new Date(2026,11,15,22).toISOString();
  const keys=['', '2026-12-16', time, '2026-12-15'].sort((a,b)=>dueSortKey(a).localeCompare(dueSortKey(b)));
  assert.deepEqual(keys,[time,'2026-12-15','2026-12-16','']);
});
