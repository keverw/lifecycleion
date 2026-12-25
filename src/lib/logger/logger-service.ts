import type { LogType, LogOptions } from './types';
import {
  snapshotLogOptions,
  type SnapshotLogOptions,
} from './internal/log-options';

/**
 * LoggerService for scoped logging with service names
 */
export class LoggerService {
  private handleLog: (
    type: LogType,
    template: string,
    options?: SnapshotLogOptions,
  ) => void;
  /**
   * Renders an error for `errorObject`, supplied by the `Logger` that made this.
   *
   * Handed down rather than called here, so a service logger masks with the logger's own
   * `redactFunction` and reports a redaction failure to its `onFormatError`. Calling
   * the shared helper directly instead left this the one surface that rendered an error
   * with the library defaults - masking differently from the same logger's `errorObject`
   * and from its params, and writing failures to the console the caller had replaced.
   */
  private renderErrorObject: (
    prefix: string,
    error: unknown,
    willRender: boolean,
  ) => string;
  private serviceName: string;
  private entityName?: string;

  constructor(
    handleLog: (
      type: LogType,
      template: string,
      options?: SnapshotLogOptions,
    ) => void,
    renderErrorObject: (
      prefix: string,
      error: unknown,
      willRender: boolean,
    ) => string,
    serviceName: string,
    entityName?: string,
  ) {
    this.handleLog = handleLog;
    this.renderErrorObject = renderErrorObject;
    this.serviceName = serviceName;
    this.entityName = entityName;
  }

  /**
   * Create a scoped logger for a specific entity within this service
   */
  public entity(entityName: string): LoggerService {
    return new LoggerService(
      this.handleLog,
      this.renderErrorObject,
      this.serviceName,
      entityName,
    );
  }

  /**
   * Log an error message
   */
  public error(message: string, options?: LogOptions): void {
    this.handleLog('error', message, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
    });
  }

  /**
   * Log an error object with optional prefix
   */
  public errorObject(
    prefix: string,
    error: unknown,
    options?: LogOptions,
  ): void {
    const logOptions = snapshotLogOptions(options);
    const message = this.renderErrorObject(
      prefix,
      error,
      Boolean(logOptions.params),
    );

    this.handleLog('error', message, {
      ...logOptions,
      serviceName: this.serviceName,
      entityName: this.entityName,
      error,
    });
  }

  /**
   * Log an informational message
   */
  public info(message: string, options?: LogOptions): void {
    this.handleLog('info', message, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
    });
  }

  /**
   * Log a warning message
   */
  public warn(message: string, options?: LogOptions): void {
    this.handleLog('warn', message, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
    });
  }

  /**
   * Log a success message
   */
  public success(message: string, options?: LogOptions): void {
    this.handleLog('success', message, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
    });
  }

  /**
   * Log a notice message
   */
  public notice(message: string, options?: LogOptions): void {
    this.handleLog('notice', message, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
    });
  }

  /**
   * Log a debug message
   */
  public debug(message: string, options?: LogOptions): void {
    this.handleLog('debug', message, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
    });
  }

  /**
   * Log a raw message without any formatting
   */
  public raw(message: string, options?: LogOptions): void {
    this.handleLog('raw', message, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
    });
  }
}
