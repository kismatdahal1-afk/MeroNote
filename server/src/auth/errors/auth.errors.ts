export class AuthServiceError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "AuthServiceError";
    this.statusCode = statusCode;
  }
}
