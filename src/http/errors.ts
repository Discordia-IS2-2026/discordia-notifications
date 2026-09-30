import { STATUS_CODES } from 'node:http';

export type HttpErrorHeaders = Readonly<Record<string, string>>;

export class HttpError extends Error {
  public readonly title: string;

  constructor(
    public readonly status: number,
    public readonly detail: string,
    title: string = STATUS_CODES[status] ?? 'Error',
    public readonly headers: HttpErrorHeaders = {},
  ) {
    super(detail);
    this.name = 'HttpError';
    this.title = title;
  }
}

export class NotFoundError extends HttpError {
  constructor(detail: string) {
    super(404, detail);
    this.name = 'NotFoundError';
  }
}

export class MethodNotAllowedError extends HttpError {
  constructor(allowedMethods: readonly string[], detail = 'method not allowed') {
    super(405, detail, undefined, { Allow: allowedMethods.join(', ') });
    this.name = 'MethodNotAllowedError';
  }
}
