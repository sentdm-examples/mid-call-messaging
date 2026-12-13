import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isE164, lastFour, lastTwo, maskPhone, normalize } from '../src/phone';

describe('normalize', () => {
  test('turns common US formats into E.164', () => {
    for (const input of ['4155550111', '(415) 555-0111', '415.555.0111', '1 415 555 0111', '+1 415-555-0111', '001 415 555 0111']) {
      assert.equal(normalize(input), '+14155550111', input);
    }
  });

  test('keeps a number from another country', () => {
    assert.equal(normalize('+44 20 7946 0958'), '+442079460958');
  });

  test('rejects text, short numbers and a plus in the middle', () => {
    for (const input of ['', 'call me', '12345', '415555', '+1+415555011', '555-0111 ext 4', null, undefined, 4155550111]) {
      assert.equal(normalize(input), null, String(input));
    }
  });

  test('does not guess a country for a ten digit number when the default is not +1', () => {
    assert.equal(normalize('2079460958', '+44'), '+442079460958');
  });
});

describe('isE164', () => {
  test('accepts only a plus, a nonzero digit and 8 to 15 digits in total', () => {
    assert.equal(isE164('+14155550111'), true);
    assert.equal(isE164('14155550111'), false);
    assert.equal(isE164('+0155550111'), false);
    assert.equal(isE164('+1415'), false);
  });
});

describe('maskPhone', () => {
  test('shows the country and area part and the last four digits only', () => {
    assert.equal(maskPhone('+14155550111'), '+1415***0111');
  });

  test('never echoes something that is not a full number', () => {
    assert.equal(maskPhone('555-0111'), '***');
    assert.equal(maskPhone(null), '***');
    assert.equal(maskPhone(''), '***');
  });

  test('lastFour and lastTwo read from the end', () => {
    assert.equal(lastFour('+14155550111'), '0111');
    assert.equal(lastTwo('+14155550111'), '11');
  });
});
