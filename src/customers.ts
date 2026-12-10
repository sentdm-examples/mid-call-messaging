import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isE164 } from './phone';
import type { CustomerRecord, Store } from './store';

/** Fictional Brightline Fiber customers. Every number is in the 555 01xx block reserved for examples. */
export const DEMO_CUSTOMERS: readonly CustomerRecord[] = [
  {
    id: 'cus_4f1c9a27b3e8',
    name: 'Elena Brooks',
    accountNumber: '40281735',
    phone: '+14155550111',
    plan: 'Fiber 500',
    outageArea: 'Maple Hill',
    outageActive: true,
    balanceDueCents: 8420,
  },
  {
    id: 'cus_a62d03e5c917',
    name: 'Tom Navarro',
    accountNumber: '40395128',
    phone: '+14155550122',
    plan: 'Fiber Gigabit',
    outageArea: 'Harbor Point',
    outageActive: false,
    balanceDueCents: 0,
  },
  {
    id: 'cus_d8b7714e0a5f',
    name: 'Dana Whitfield',
    accountNumber: '40517364',
    phone: '+14155550133',
    plan: 'Fiber 300',
    outageArea: 'Cedar Flats',
    outageActive: true,
    balanceDueCents: 12999,
  },
  {
    id: 'cus_3e90c5b2d46a',
    name: 'Marcus Ortega',
    accountNumber: '40628491',
    phone: '+14155550144',
    plan: 'Fiber 500',
    outageArea: 'Pine Ridge',
    outageActive: false,
    balanceDueCents: 5500,
  },
];

export async function seedDemoCustomers(store: Store): Promise<void> {
  await store.replaceCustomers([...DEMO_CUSTOMERS]);
}

/** The customers file is wrong. Every problem names the file, the entry and the field, and holds no phone number. */
export class CustomersFileError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(problems.join('\n'));
    this.name = 'CustomersFileError';
    this.problems = problems;
  }
}

const FILE_FIELDS = ['accountNumber', 'name', 'phone', 'plan', 'outageArea', 'balanceDue', 'outageActive'] as const;
const MAX_FIELD_LENGTH = 80;

/**
 * Reads customers from a JSON file: an array of {accountNumber, name, phone, plan, outageArea, balanceDue} with an
 * optional outageActive flag. Everything is checked before anything is returned, and all problems are reported together.
 */
export function loadCustomersFile(path: string): CustomerRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'error';
    const reason = error instanceof SyntaxError ? 'is not valid JSON' : `cannot be read (${code})`;
    throw new CustomersFileError([`CUSTOMERS_FILE ${path} ${reason}.`]);
  }
  return validateCustomers(parsed, path, `CUSTOMERS_FILE ${path}`);
}

/**
 * Reads the same array from a JSON string, for hosts that have no file system, such as Vercel. The checks and the
 * messages are those of the file, naming CUSTOMERS_JSON. A message never holds a value from the text, and a syntax
 * error never repeats any of it.
 */
export function loadCustomersJson(json: string): CustomerRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new CustomersFileError(['CUSTOMERS_JSON is not valid JSON.']);
  }
  return validateCustomers(parsed, 'CUSTOMERS_JSON', 'CUSTOMERS_JSON');
}

/** `source` starts each problem about an entry, and `label` names the whole array in a problem about it. */
function validateCustomers(parsed: unknown, source: string, label: string): CustomerRecord[] {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new CustomersFileError([`${label} must hold a JSON array with at least one customer.`]);
  }

  const problems: string[] = [];
  const customers: CustomerRecord[] = [];
  const accountAt = new Map<string, number>();
  const phoneAt = new Map<string, number>();

  parsed.forEach((entry: unknown, index) => {
    const problem = (field: string, message: string) => problems.push(`${source} entry ${index}, field "${field}": ${message}`);
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      problems.push(`${source} entry ${index}: must be an object.`);
      return;
    }
    const record: Record<string, unknown> = { ...entry };
    for (const key of Object.keys(record)) {
      if (!(FILE_FIELDS as readonly string[]).includes(key)) problem(key, 'is not a known field.');
    }

    const text = (field: string, max = MAX_FIELD_LENGTH): string | null => {
      const value = record[field];
      if (typeof value !== 'string' || value.trim() === '') {
        problem(field, 'is required and must be a non-empty string.');
        return null;
      }
      if (value.trim().length > max) {
        problem(field, `must be ${max} characters or fewer.`);
        return null;
      }
      return value.trim();
    };

    const accountNumber = text('accountNumber');
    if (accountNumber !== null && !/^\d{8}$/.test(accountNumber)) problem('accountNumber', 'must be exactly 8 digits.');
    const name = text('name');
    const phone = text('phone');
    if (phone !== null && !isE164(phone)) problem('phone', 'must be a phone number in E.164 format, such as +14155550100.');
    const plan = text('plan');
    const outageArea = text('outageArea');

    let balanceDueCents: number | null = null;
    const balance = text('balanceDue');
    if (balance !== null) {
      if (/^\d{1,7}(\.\d{1,2})?$/.test(balance)) balanceDueCents = Math.round(Number(balance) * 100);
      else problem('balanceDue', 'must be an amount as a string such as "42.50".');
    }

    const outageActive = record.outageActive;
    if (outageActive !== undefined && typeof outageActive !== 'boolean') problem('outageActive', 'must be true or false when it is set.');

    if (accountNumber !== null && /^\d{8}$/.test(accountNumber)) {
      const first = accountAt.get(accountNumber);
      if (first !== undefined) problem('accountNumber', `is the same as the account number of entry ${first}.`);
      else accountAt.set(accountNumber, index);
    }
    if (phone !== null && isE164(phone)) {
      const first = phoneAt.get(phone);
      if (first !== undefined) problem('phone', `is the same as the phone number of entry ${first}.`);
      else phoneAt.set(phone, index);
    }

    if (accountNumber && name && phone && plan && outageArea && balanceDueCents !== null) {
      customers.push({
        id: `cus_${createHash('sha256').update(`customer:${accountNumber}`).digest('hex').slice(0, 12)}`,
        accountNumber,
        name,
        phone,
        plan,
        outageArea,
        outageActive: outageActive === true,
        balanceDueCents,
      });
    }
  });

  if (problems.length > 0) throw new CustomersFileError(problems);
  return customers;
}

export function findByPhone(store: Store, phone: string): Promise<CustomerRecord | null> {
  return store.findCustomerByPhone(phone);
}

/** Accepts the number as a person says or types it: spaces and dashes are ignored. */
export async function findByAccountNumber(store: Store, accountNumber: string): Promise<CustomerRecord | null> {
  const digits = accountNumber.replace(/[\s-]/g, '');
  return /^\d{8}$/.test(digits) ? store.findCustomerByAccount(digits) : null;
}

/** The last ten digits, which are the same with or without a country code. Shorter numbers are padded, so they never match a real one. */
const lastTenDigits = (digits: string): string => digits.replace(/\D/g, '').slice(-10).padStart(10, 'x');

/**
 * Finds the customer whose account number and mobile number both match what the caller said. The mobile number may carry
 * a country code: only its last ten digits count. The comparison takes the same time whether or not the account exists,
 * so that the answer does not tell a caller which of the two was wrong.
 */
export async function matchCustomer(store: Store, accountNumber: string, mobileDigits: string): Promise<CustomerRecord | null> {
  const customer = await findByAccountNumber(store, accountNumber);
  const onFile = Buffer.from(lastTenDigits(customer?.phone ?? ''));
  const given = Buffer.from(lastTenDigits(mobileDigits));
  const same = timingSafeEqual(onFile, given);
  return customer && same ? customer : null;
}

export function firstName(customer: CustomerRecord): string {
  return customer.name.split(' ')[0] ?? customer.name;
}

export function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
