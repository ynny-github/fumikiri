// Checks the usage file against its JSON Schema. Run with: node --test claude-code/tests/schema.mjs
// It is apart from the other tests because `claude plugin test` cannot read a JSON file.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SCHEMA_VERSION, usageFile } from '../core/usage-file.ts'

const schema = JSON.parse(readFileSync(new URL(`../../schema/usage.v${SCHEMA_VERSION}.schema.json`, import.meta.url), 'utf8'))
const NOTES = ['$schema', 'title', 'description']

/** Supports only the keywords the schema uses, and fails on any other, so that none is skipped unnoticed. */
function check(s, value, path = '$') {
  for (const [key, want] of Object.entries(s)) {
    if (NOTES.includes(key)) continue
    if (key === 'const') assert.equal(value, want, path)
    else if (key === 'type') assert.equal(value === null || Array.isArray(value) ? 'other' : typeof value, want, path)
    else if (key === 'minimum') assert.ok(value >= want, path)
    else if (key === 'format') assert.ok(want === 'date-time' && new Date(value).toISOString() === value, path)
    else if (key === 'required') for (const name of want) assert.ok(Object.hasOwn(value, name), `${path}.${name} is missing`)
    else if (key === 'properties') {
      for (const [name, sub] of Object.entries(want)) if (Object.hasOwn(value, name)) check(sub, value[name], `${path}.${name}`)
    } else if (key === 'additionalProperties') {
      for (const [name, v] of Object.entries(value)) if (!Object.hasOwn(s.properties ?? {}, name)) check(want, v, `${path}.${name}`)
    } else assert.fail(`${path}: unsupported keyword ${key}`)
  }
}

const now = Date.UTC(2027, 0, 1)
const readings = {
  five_hour: { percentUsed: 7.5, resetsAt: now + 1000, at: now },
  seven_day: { percentUsed: 100, resetsAt: now + 2000, at: now - 1 },
}

test('the usage file matches its schema', () => {
  check(schema, usageFile(readings, now))
  check(schema, usageFile({}, now))
})

test('the schema refuses a file that breaks the contract', () => {
  const good = usageFile(readings, now)
  assert.throws(() => check(schema, { ...good, schemaVersion: 2 }))
  assert.throws(() => check(schema, { ...good, windows: { five_hour: { percentUsed: 7 } } }))
  assert.throws(() => check(schema, { ...good, windows: { five_hour: { ...good.windows.five_hour, percentUsed: '7' } } }))
})
