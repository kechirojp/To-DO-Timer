import test from 'node:test';
import assert from 'node:assert/strict';
import {locales,missingTranslations,translate} from '../ui/i18n.mjs';

test('every message has a non-empty text in each locale', () => {
  assert.deepEqual(missingTranslations(), []);
});

test('the start button keeps its visible word in the spoken name', () => {
  for (const [locale] of locales) {
    for (const [visible,whole,exact] of [['quickAction','startQuick','startExact'],['continueAction','continueQuick','continueExact']]) {
      const word = translate(locale,visible);
      assert.ok(translate(locale,whole,{count:25}).includes(word), locale+' '+whole);
      assert.ok(translate(locale,exact,{time:'22:17'}).includes(word), locale+' '+exact);
    }
  }
});
