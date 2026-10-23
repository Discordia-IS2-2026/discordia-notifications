import assert from 'node:assert/strict';
import { STATUS_CODES } from 'node:http';

export interface ExpectedProblem {
  status: number;
  detail?: string;
  instance?: string;
}

export const assertProblemDetails = async (
  response: Response,
  expected: ExpectedProblem,
): Promise<Record<string, unknown>> => {
  assert.equal(response.status, expected.status);
  assert.equal(response.headers.get('content-type'), 'application/problem+json');
  const body = (await response.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ['detail', 'instance', 'status', 'title', 'type']);
  assert.equal(body.type, 'about:blank');
  assert.equal(body.title, STATUS_CODES[expected.status]);
  assert.equal(body.status, expected.status);
  if (expected.detail !== undefined) assert.equal(body.detail, expected.detail);
  if (expected.instance !== undefined) assert.equal(body.instance, expected.instance);
  return body;
};
