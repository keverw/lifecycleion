import type { LogType, LogOptions } from './types';
import { ERROR_OBJECT_ENTRY, ERROR_OBJECT_TOKEN } from './internal-types';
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
  private serviceName: string;
  private entityName?: string;

  constructor(
    handleLog: (
      type: LogType,
      template: string,
      options?: SnapshotLogOptions,
    ) => void,
    serviceName: string,
    entityName?: string,
  ) {
    this.handleLog = handleLog;
    this.serviceName = serviceName;
    this.entityName = entityName;
  }

  /**
   * Create a scoped logger for a specific entity within this service
   */
  public entity(entityName: string): LoggerService {
    return new LoggerService(this.handleLog, this.serviceName, entityName);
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
    this.handleLog('error', prefix, {
      ...snapshotLogOptions(options),
      serviceName: this.serviceName,
      entityName: this.entityName,
      error,
      [ERROR_OBJECT_ENTRY]: ERROR_OBJECT_TOKEN,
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
