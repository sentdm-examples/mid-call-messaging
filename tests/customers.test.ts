import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config';
import { CustomersFileError, findByAccountNumber, findByPhone, loadCustomersFile, loadCustomersJson } from '../src/customers';
import { createHarness, ELENA, testEnv } from './helpers';

const valid = (overrides: Record<string, unknown> = {}) => ({
  accountNumber: '50010001',
  name: 'Grace Holloway',
  phone: '+14155550151',
  plan: 'Fiber 500',
  outageArea: 'Lakeside',
  balanceDue: '42.50',
  ...overrides,
});

let dir: string;
let file: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mcm-customers-'));
  file = join(dir, 'customers.json');
});
afterEach(async () => rmSync(dir, { recursive: true, force: true }));

const write = (content: unknown) => writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
const problemsOf = (): string[] => {
  try {
    loadCustomersFile(file);
  } catch (error) {
    if (error instanceof CustomersFileError) return error.problems;
    throw error;
  }
  return [];
};

describe('loadCustomersFile', () => {
  test('reads valid customers, turns the balance into cents and gives each a stable id', async () => {
    write([valid(), valid({ accountNumber: '50010002', phone: '+14155550152', balanceDue: '7', outageActive: true })]);
    const customers = loadCustomersFile(file);
    assert.equal(customers.length, 2);
    assert.deepEqual(customers[0], { id: customers[0]?.id, accountNumber: '50010001', name: 'Grace Holloway', phone: '+14155550151', plan: 'Fiber 500', outageArea: 'Lakeside', outageActive: false, balanceDueCents: 4250 });
    assert.match(customers[0]?.id ?? '', /^cus_[0-9a-f]{12}$/);
    assert.equal(customers[1]?.balanceDueCents, 700);
    assert.equal(customers[1]?.outageActive, true);
    assert.equal(loadCustomersFile(file)[0]?.id, customers[0]?.id);
  });

  test('the example file in the repository is valid and uses 555 01xx numbers', async () => {
    const customers = loadCustomersFile(resolve(import.meta.dirname, '..', 'customers.example.json'));
    assert.equal(customers.length, 3);
    for (const customer of customers) assert.match(customer.phone, /^\+141555501\d\d$/);
  });

  test('each field problem names the file, the entry and the field', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ accountNumber: '1234' }, 'accountNumber'],
      [{ accountNumber: 40281735 }, 'accountNumber'],
      [{ name: '' }, 'name'],
      [{ name: 'x'.repeat(81) }, 'name'],
      [{ phone: '4155550151' }, 'phone'],
      [{ phone: '+0155550151' }, 'phone'],
      [{ plan: undefined }, 'plan'],
      [{ outageArea: '   ' }, 'outageArea'],
      [{ balanceDue: '42,50' }, 'balanceDue'],
      [{ balanceDue: 42.5 }, 'balanceDue'],
      [{ balanceDue: '-1.00' }, 'balanceDue'],
      [{ outageActive: 'yes' }, 'outageActive'],
      [{ notes: 'extra' }, 'notes'],
    ];
    for (const [change, field] of cases) {
      write([valid(), valid({ accountNumber: '50010002', phone: '+14155550152', ...change })]);
      const problems = problemsOf();
      assert.equal(problems.length, 1, `${field}: ${problems.join(' / ')}`);
      assert.ok(problems[0]?.startsWith(`${file} entry 1, field "${field}":`), problems[0]);
    }
  });

  test('every problem in the file is reported together', async () => {
    write([valid({ name: '' }), valid({ accountNumber: '50010002', phone: 'nope' }), 'text']);
    const problems = problemsOf();
    assert.equal(problems.length, 3);
    assert.match(problems[2] ?? '', /entry 2: must be an object/);
  });

  test('duplicate account numbers and duplicate phone numbers are rejected, without printing the number', async () => {
    write([valid(), valid({ phone: '+14155550152' })]);
    assert.deepEqual(problemsOf(), [`${file} entry 1, field "accountNumber": is the same as the account number of entry 0.`]);
    write([valid(), valid({ accountNumber: '50010002' })]);
    assert.deepEqual(problemsOf(), [`${file} entry 1, field "phone": is the same as the phone number of entry 0.`]);
  });

  test('no error message holds the phone numbers from the file, even when a number is wrong', async () => {
    write([valid({ phone: '+14155550999 ext 4' }), valid({ phone: '+14155550151' })]);
    const text = problemsOf().join('\n');
    assert.ok(text.length > 0);
    assert.ok(!text.includes('4155550999') && !text.includes('4155550151'), text);
  });

  test('a missing file, bad JSON, a non array and an empty array each name the file', async () => {
    assert.match(problemsOf().join(), new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} cannot be read \\(ENOENT\\)`));
    write('{ not json');
    assert.match(problemsOf().join(), /is not valid JSON/);
    write({ accountNumber: '50010001' });
    assert.match(problemsOf().join(), /JSON array with at least one customer/);
    write([]);
    assert.match(problemsOf().join(), /JSON array with at least one customer/);
    assert.ok(problemsOf().every((problem) => problem.includes(file)));
  });
});

describe('CUSTOMERS_FILE in the config and the services', () => {
  test('is null by default, and a relative path is resolved from the working directory', async () => {
    assert.equal(loadConfig(testEnv()).customersFile, null);
    assert.equal(loadConfig(testEnv({ CUSTOMERS_FILE: 'data/customers.json' })).customersFile, resolve(process.cwd(), 'data/customers.json'));
    assert.equal(loadConfig(testEnv({ CUSTOMERS_FILE: file })).customersFile, file);
  });

  test('the demo customers are not seeded when a file is set, and file customers are found by phone and account number', async () => {
    write([valid(), valid({ accountNumber: '50010002', phone: '+14155550152', name: 'Noah Fischer' })]);
    const h = await createHarness({ env: { CUSTOMERS_FILE: file } });
    assert.deepEqual((await h.store.listCustomers()).map((customer) => customer.name), ['Grace Holloway', 'Noah Fischer']);
    assert.equal(await findByPhone(h.store, ELENA.phone), null);
    assert.equal(await findByAccountNumber(h.store, ELENA.accountNumber), null);
    assert.equal((await findByPhone(h.store, '+14155550151'))?.name, 'Grace Holloway');
    assert.equal((await findByAccountNumber(h.store, '5001 0002'))?.name, 'Noah Fischer');
    assert.ok(h.logs.some((line) => line.includes('Loaded 2 customers')));
    assert.ok(!h.logs.join('\n').includes('+14155550151'));
  });

  test('without a file the demo customers are seeded', async () => {
    const h = await createHarness();
    assert.equal((await findByPhone(h.store, ELENA.phone))?.name, 'Elena Brooks');
  });

  test('a bad file stops startup with an error that names the file', async () => {
    write([valid({ phone: 'bad' })]);
    await assert.rejects(createHarness({ env: { CUSTOMERS_FILE: file } }), (error: unknown) => error instanceof CustomersFileError && error.message.includes(file) && error.message.includes('"phone"'));
  });

  test('a file customer can verify and receive the code at the number on file', async () => {
    write([valid()]);
    const h = await createHarness({ env: { CUSTOMERS_FILE: file } });
    const customer = await findByPhone(h.store, '+14155550151');
    assert.ok(customer);
    await h.store.startCall({ id: 'call_file', sessionId: 's', callerMasked: null }, h.clock.now());
    assert.equal((await h.services.texts.sendCode('call_file', customer.id)).kind, 'sent');
    assert.equal(h.messenger.sent[0]?.to, '+14155550151');
  });
});

describe('customers that are removed from the file', () => {
  test('a customer who is no longer in the file cannot be found or texted, even in an existing database', async () => {
    write([valid(), valid({ accountNumber: '50010002', phone: '+14155550152', name: 'Noah Fischer' })]);
    const first = await createHarness({ env: { CUSTOMERS_FILE: file } });
    const noah = await findByPhone(first.store, '+14155550152');
    assert.ok(noah);

    write([valid()]);
    const second = await createHarness({ env: { CUSTOMERS_FILE: file }, store: first.store });
    assert.equal(await findByPhone(second.store, '+14155550152'), null);
    assert.equal(await findByAccountNumber(second.store, '50010002'), null);
    assert.equal((await findByPhone(second.store, '+14155550151'))?.name, 'Grace Holloway');
    await second.store.startCall({ id: 'call_removed', sessionId: 's', callerMasked: null }, second.clock.now());
    assert.deepEqual(await second.services.texts.sendCode('call_removed', noah.id), { kind: 'refused', reason: 'unknown_customer' });
    assert.equal(second.messenger.sent.length, 0);
  });

  test('switching from the demo customers to a file makes the demo customers unreachable', async () => {
    const demo = await createHarness();
    assert.equal((await findByPhone(demo.store, ELENA.phone))?.name, 'Elena Brooks');
    write([valid()]);
    const withFile = await createHarness({ env: { CUSTOMERS_FILE: file }, store: demo.store });
    assert.equal(await findByPhone(withFile.store, ELENA.phone), null);
    assert.equal(await findByAccountNumber(withFile.store, ELENA.accountNumber), null);
  });

  test('a customer who changes phone number in the file keeps the account and loses the old number', async () => {
    write([valid()]);
    const first = await createHarness({ env: { CUSTOMERS_FILE: file } });
    write([valid({ phone: '+14155550160' })]);
    const second = await createHarness({ env: { CUSTOMERS_FILE: file }, store: first.store });
    assert.equal(await findByPhone(second.store, '+14155550151'), null);
    assert.equal((await findByPhone(second.store, '+14155550160'))?.accountNumber, '50010001');
  });
});

describe('loadCustomersJson', () => {
  const two = [valid(), valid({ accountNumber: '50010002', phone: '+14155550152', name: 'Noah Fischer', outageActive: true, balanceDue: '0.00' })];
  const problemsOfJson = (json: string): string[] => {
    try {
      loadCustomersJson(json);
    } catch (error) {
      if (error instanceof CustomersFileError) return error.problems;
      throw error;
    }
    return [];
  };

  test('reads the same array as the file, with the same ids and cents', () => {
    write(two);
    assert.deepEqual(loadCustomersJson(JSON.stringify(two)), loadCustomersFile(file));
    const [grace, noah] = loadCustomersJson(JSON.stringify(two));
    assert.equal(grace?.balanceDueCents, 4250);
    assert.equal(noah?.outageActive, true);
    assert.match(grace?.id ?? '', /^cus_[0-9a-f]{12}$/);
  });

  test('text that is not JSON, not an array or an empty array is refused by name, and a syntax error repeats none of the text', () => {
    const junk = 'SECRETWORD {not json';
    assert.deepEqual(problemsOfJson(junk), ['CUSTOMERS_JSON is not valid JSON.']);
    assert.match(problemsOfJson('{"accountNumber":"50010001"}').join(), /CUSTOMERS_JSON must hold a JSON array with at least one customer/);
    assert.match(problemsOfJson('[]').join(), /CUSTOMERS_JSON must hold a JSON array with at least one customer/);
    assert.match(problemsOfJson('"text"').join(), /JSON array/);
    assert.match(problemsOfJson('').join(), /not valid JSON/);
  });

  test('each field problem names CUSTOMERS_JSON, the entry and the field', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ accountNumber: '1234' }, 'entry 0, field "accountNumber"'],
      [{ phone: 'bad' }, 'entry 0, field "phone"'],
      [{ name: '' }, 'entry 0, field "name"'],
      [{ plan: 7 }, 'entry 0, field "plan"'],
      [{ outageArea: 'x'.repeat(200) }, 'entry 0, field "outageArea"'],
      [{ balanceDue: '12,50' }, 'entry 0, field "balanceDue"'],
      [{ outageActive: 'yes' }, 'entry 0, field "outageActive"'],
      [{ nickname: 'Gee' }, 'entry 0, field "nickname"'],
    ];
    for (const [overrides, expected] of cases) {
      const problems = problemsOfJson(JSON.stringify([valid(overrides)]));
      assert.ok(problems.some((problem) => problem.startsWith('CUSTOMERS_JSON ') && problem.includes(expected)), `${expected}: ${problems.join(' | ')}`);
    }
    assert.match(problemsOfJson(JSON.stringify([valid(), 'text'])).join(), /CUSTOMERS_JSON entry 1: must be an object/);
    assert.match(problemsOfJson(JSON.stringify([valid(), [1]])).join(), /CUSTOMERS_JSON entry 1: must be an object/);
  });

  test('a missing field and a repeated account or phone are named by entry, and every problem is reported together', () => {
    const { name: _name, ...noName } = valid({ accountNumber: '50010009', phone: '+14155550159' });
    const problems = problemsOfJson(JSON.stringify([valid(), valid({ phone: '+14155550152' }), noName, valid({ accountNumber: '50010003', phone: '+14155550151' })]));
    assert.ok(problems.some((problem) => problem.includes('entry 1, field "accountNumber": is the same as the account number of entry 0')));
    assert.ok(problems.some((problem) => problem.includes('entry 2, field "name"')));
    assert.ok(problems.some((problem) => problem.includes('entry 3, field "phone": is the same as the phone number of entry 0')));
    assert.equal(problems.length, 3);
  });

  test('no problem holds a value from the text: no name, number, plan, area or amount', () => {
    const entry = valid({ accountNumber: '9999', name: 'Zelda Zebra', phone: '+1415555SECRET', plan: 'Plan Secret', outageArea: 'Area Secret', balanceDue: 'twelve', outageActive: 'Maybe' });
    const text = problemsOfJson(JSON.stringify([entry])).join('\n');
    for (const value of ['9999', 'Zelda', 'Zebra', 'SECRET', 'Plan Secret', 'Area Secret', 'twelve', 'Maybe']) assert.ok(!text.includes(value), `${value} is in the problems`);
    assert.ok(text.length > 0);
  });
});

describe('CUSTOMERS_JSON in the config and the services', () => {
  const two = JSON.stringify([valid(), valid({ accountNumber: '50010002', phone: '+14155550152', name: 'Noah Fischer' })]);

  test('is null by default and when it holds only spaces, and keeps the text when set', () => {
    assert.equal(loadConfig(testEnv()).customersJson, null);
    assert.equal(loadConfig(testEnv({ CUSTOMERS_JSON: '   ' })).customersJson, null);
    assert.equal(loadConfig(testEnv({ CUSTOMERS_JSON: two })).customersJson, two);
  });

  test('together with CUSTOMERS_FILE it is a startup error that names both variables', () => {
    assert.throws(
      () => loadConfig(testEnv({ CUSTOMERS_JSON: two, CUSTOMERS_FILE: file })),
      (error: unknown) => error instanceof ConfigError && error.problems.some((problem) => problem.includes('CUSTOMERS_FILE') && problem.includes('CUSTOMERS_JSON') && !problem.includes('Grace')),
    );
  });

  test('the demo customers are not seeded, the listed ones are found by account number and phone, and nothing from the text is logged', async () => {
    const h = await createHarness({ env: { CUSTOMERS_JSON: two } });
    assert.deepEqual((await h.store.listCustomers()).map((customer) => customer.name), ['Grace Holloway', 'Noah Fischer']);
    assert.equal(await findByPhone(h.store, ELENA.phone), null);
    assert.equal(await findByAccountNumber(h.store, ELENA.accountNumber), null);
    assert.equal((await findByPhone(h.store, '+14155550151'))?.name, 'Grace Holloway');
    assert.equal((await findByAccountNumber(h.store, '5001 0002'))?.name, 'Noah Fischer');
    assert.ok(h.logs.includes('Loaded 2 customers from CUSTOMERS_JSON.'));
    const logged = h.logs.join('\n');
    for (const value of ['+14155550151', '50010001', 'Grace', 'Holloway', 'Lakeside']) assert.ok(!logged.includes(value), `${value} was logged`);
  });

  test('a bad text stops startup with an error that names CUSTOMERS_JSON', async () => {
    await assert.rejects(
      createHarness({ env: { CUSTOMERS_JSON: JSON.stringify([valid({ phone: 'bad' })]) } }),
      (error: unknown) => error instanceof CustomersFileError && error.message.includes('CUSTOMERS_JSON entry 0, field "phone"') && !error.message.includes('bad'),
    );
    await assert.rejects(createHarness({ env: { CUSTOMERS_JSON: 'nonsense' } }), (error: unknown) => error instanceof CustomersFileError && error.message === 'CUSTOMERS_JSON is not valid JSON.');
  });

  test('a customer who is no longer listed becomes inactive in an existing database, and the demo customers stay unreachable', async () => {
    const demo = await createHarness();
    assert.equal((await findByPhone(demo.store, ELENA.phone))?.name, 'Elena Brooks');
    const first = await createHarness({ env: { CUSTOMERS_JSON: two }, store: demo.store });
    assert.equal(await findByPhone(first.store, ELENA.phone), null);
    const noah = await findByPhone(first.store, '+14155550152');
    assert.ok(noah);

    const second = await createHarness({ env: { CUSTOMERS_JSON: JSON.stringify([valid()]) }, store: first.store });
    assert.equal(await findByPhone(second.store, '+14155550152'), null);
    assert.equal(await findByAccountNumber(second.store, '50010002'), null);
    assert.equal((await findByPhone(second.store, '+14155550151'))?.name, 'Grace Holloway');
    await second.store.startCall({ id: 'call_json_removed', sessionId: 's', callerMasked: null }, second.clock.now());
    assert.deepEqual(await second.services.texts.sendCode('call_json_removed', noah.id), { kind: 'refused', reason: 'unknown_customer' });
  });

  test('a listed customer can verify and receive the code at the number on file', async () => {
    const h = await createHarness({ env: { CUSTOMERS_JSON: two } });
    const customer = await findByPhone(h.store, '+14155550151');
    assert.ok(customer);
    await h.store.startCall({ id: 'call_json', sessionId: 's', callerMasked: null }, h.clock.now());
    assert.equal((await h.services.texts.sendCode('call_json', customer.id)).kind, 'sent');
    assert.equal(h.messenger.sent[0]?.to, '+14155550151');
  });
});
