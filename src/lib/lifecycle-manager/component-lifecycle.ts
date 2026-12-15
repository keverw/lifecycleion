import type {
  LifecycleCommon,
  ComponentLifecycleRef,
  ComponentOperationResult,
  ComponentStatus,
  ComponentStallInfo,
  LifecycleManagerStatus,
  DependencyValidationResult,
  LifecycleSignalStatus,
  ShutdownEscalationStatus,
  RestartComponentOptions,
  RestartResult,
  RestartAllOptions,
  ShutdownResult,
  SignalBroadcastResult,
  StartComponentOptions,
  StartupOptions,
  StartupOrderResult,
  StartupResult,
  StopComponentOptions,
  StopAllOptions,
  SystemState,
  MessageResult,
  BroadcastResult,
  BroadcastOptions,
  SendMessageOptions,
  GetValueOptions,
  HealthCheckResult,
  HealthReport,
  ValueResult,
  LifecycleInternalCallbacks,
} from './types';
import { observeVoidHookResult } from './internal/void-hook-result';

export class ComponentLifecycle implements ComponentLifecycleRef {
  private readonly manager: LifecycleCommon;
  private readonly componentName: string;
  private readonly internalCallbacks: LifecycleInternalCallbacks;

  constructor(
    manager: LifecycleCommon,
    componentName: string,
    internalCallbacks: LifecycleInternalCallbacks,
  ) {
    this.manager = manager;
    this.componentName = componentName;
    this.internalCallbacks = internalCallbacks;
  }

  public on<T = unknown>(
    event: string,
    callback: (data: T) => void | Promise<void>,
  ): () => void {
    return this.manager.on(event, callback);
  }

  public once<T = unknown>(
    event: string,
    callback: (data: T) => void | Promise<void>,
  ): () => void {
    return this.manager.once(event, callback);
  }

  public hasListener<T = unknown>(
    event: string,
    callback: (data: T) => void | Promise<void>,
  ): boolean {
    return this.manager.hasListener(event, callback);
  }

  public hasListeners(event: string): boolean {
    return this.manager.hasListeners(event);
  }

  public listenerCount(event: string): number {
    return this.manager.listenerCount(event);
  }

  public hasComponent(name: string): boolean {
    return this.manager.hasComponent(name);
  }

  public isComponentRunning(name: string): boolean {
    return this.manager.isComponentRunning(name);
  }

  public getComponentNames(): string[] {
    return this.manager.getComponentNames();
  }

  public getRunningComponentNames(): string[] {
    return this.manager.getRunningComponentNames();
  }

  public getComponentCount(): number {
    return this.manager.getComponentCount();
  }

  public getRunningComponentCount(): number {
    return this.manager.getRunningComponentCount();
  }

  public getStalledComponentCount(): number {
    return this.manager.getStalledComponentCount();
  }

  public getStoppedComponentCount(): number {
    return this.manager.getStoppedComponentCount();
  }

  public getComponentStatus(name: string): ComponentStatus | undefined {
    return this.manager.getComponentStatus(name);
  }

  public getAllComponentStatuses(): ComponentStatus[] {
    return this.manager.getAllComponentStatuses();
  }

  public getSystemState(): SystemState {
    return this.manager.getSystemState();
  }

  public getStatus(): LifecycleManagerStatus {
    return this.manager.getStatus();
  }

  public getStalledComponents(): ComponentStallInfo[] {
    return this.manager.getStalledComponents();
  }

  public getStalledComponentNames(): string[] {
    return this.manager.getStalledComponentNames();
  }

  public getStoppedComponentNames(): string[] {
    return this.manager.getStoppedComponentNames();
  }

  public getStartupOrder(): StartupOrderResult {
    return this.manager.getStartupOrder();
  }

  public validateDependencies(): DependencyValidationResult {
    return this.manager.validateDependencies();
  }

  public startAllComponents(
    options?: StartupOptions | null,
  ): Promise<StartupResult> {
    return this.manager.startAllComponents(options);
  }

  /**
   * Requested as this component, so a shutdown it awaits from its own `start()` does
   * not wait on that start - even after the hook has already yielded.
   */
  public stopAllComponents(
    options?: StopAllOptions | null,
  ): Promise<ShutdownResult> {
    return this.internalCallbacks.stopAllComponentsInternal(options);
  }

  /** Requested as this component, for the reason {@link stopAllComponents} gives. */
  public restartAllComponents(
    options?: RestartAllOptions | null,
  ): Promise<RestartResult> {
    return this.internalCallbacks.restartAllComponentsInternal(options);
  }

  public startComponent(
    name: string,
    options?: StartComponentOptions | null,
  ): Promise<ComponentOperationResult> {
    return this.manager.startComponent(name, options);
  }

  public stopComponent(
    name: string,
    options?: StopComponentOptions | null,
  ): Promise<ComponentOperationResult> {
    return this.manager.stopComponent(name, options);
  }

  public restartComponent(
    name: string,
    options?: RestartComponentOptions | null,
  ): Promise<ComponentOperationResult> {
    return this.manager.restartComponent(name, options);
  }

  public attachSignals(): void {
    observeVoidHookResult(
      this.manager.attachSignals(),
      'lifecycle-manager signal attach from a component',
    );
  }

  public detachSignals(): void {
    observeVoidHookResult(
      this.manager.detachSignals(),
      'lifecycle-manager signal detach from a component',
    );
  }

  public getSignalStatus(): LifecycleSignalStatus {
    return this.manager.getSignalStatus();
  }

  public getShutdownEscalationStatus(): ShutdownEscalationStatus {
    return this.manager.getShutdownEscalationStatus();
  }

  public triggerReload(): Promise<SignalBroadcastResult> {
    return this.manager.triggerReload();
  }

  public triggerInfo(): Promise<SignalBroadcastResult> {
    return this.manager.triggerInfo();
  }

  public triggerDebug(): Promise<SignalBroadcastResult> {
    return this.manager.triggerDebug();
  }

  // ============================================================================
  // Component Messaging (with automatic 'from' tracking)
  // ============================================================================

  /**
   * Send a message to another component
   *
   * When called from within a component, automatically tracks the sender.
   * The 'from' parameter will be set to this component's name.
   *
   * @param componentName - Target component name
   * @param payload - Message payload
   * @param options - Optional message options (timeout override)
   * @returns Result with sent status, data, and any errors
   */
  public sendMessageToComponent(
    componentName: string,
    payload: unknown,
    options?: SendMessageOptions | null,
  ): Promise<MessageResult> {
    // Call internal callback with automatic 'from' tracking
    // Automatically passes this component's name as 'from'
    return this.internalCallbacks.sendMessageInternal(
      componentName,
      payload,
      this.componentName,
      options,
    );
  }

  /**
   * Broadcast a message to multiple components
   *
   * When called from within a component, automatically tracks the sender.
   * The 'from' parameter will be set to this component's name.
   *
   * @param payload - Message payload
   * @param options - Filtering options and message timeout override
   * @returns Array of results, one per component
   */
  public broadcastMessage(
    payload: unknown,
    options?: BroadcastOptions | null,
  ): Promise<BroadcastResult[]> {
    // Call internal callback with automatic 'from' tracking
    // Automatically passes this component's name as 'from'
    return this.internalCallbacks.broadcastMessageInternal(
      payload,
      this.componentName,
      options,
    );
  }

  // ============================================================================
  // Health Checks
  // ============================================================================

  /**
   * Check the health of a specific component
   *
   * @param name - Component name
   * @returns Health check result
   */
  public checkComponentHealth(name: string): Promise<HealthCheckResult> {
    return this.manager.checkComponentHealth(name);
  }

  /**
   * Check the health of all running components
   *
   * @returns Aggregate health report
   */
  public checkAllHealth(): Promise<HealthReport> {
    return this.manager.checkAllHealth();
  }

  // ============================================================================
  // Shared Values (with automatic 'from' tracking)
  // ============================================================================

  /**
   * Request a value from another component
   *
   * When called from within a component, automatically tracks the requester.
   * The 'from' parameter will be set to this component's name.
   *
   * @param componentName - Target component name
   * @param key - Value key
   * @returns Result with found status, value, and metadata
   */
  public getValue<T = unknown>(
    componentName: string,
    key: string,
    options?: GetValueOptions | null,
  ): ValueResult<T> {
    // Call internal callback with automatic 'from' tracking
    // Automatically passes this component's name as 'from'
    return this.internalCallbacks.getValueInternal<T>(
      componentName,
      key,
      this.componentName,
      options,
    );
  }
}
