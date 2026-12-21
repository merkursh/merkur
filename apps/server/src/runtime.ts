import { OpaqueWebBuildPin } from '@merkur/config';
import { MerkurLoggerLayer } from '@merkur/logger';
import { ConfigProvider, Effect, Layer, ManagedRuntime } from 'effect';

import { ServerConfigLive, type ServerConfigService } from './config';
import { DatabaseLive, DatabaseService } from './db/client';
import { TelemetryLive } from './observability/telemetry';
import {
  AccountTelemetryServiceTag,
  createAccountTelemetryService,
} from './services/account-telemetry-service';
import { AuthServiceLive, type AuthServiceTag } from './services/auth-service';
import { BillingServiceLive, type BillingServiceTag } from './services/billing-service';
import { BoxHostServiceLive, type BoxHostServiceTag } from './services/box-host-service';
import {
  BoxSnapshotServiceLive,
  type BoxSnapshotServiceTag,
} from './services/box-snapshot-service';
import {
  BrowserPresenceServiceLive,
  type BrowserPresenceServiceTag,
} from './services/browser-session-presence';
import { ConnectionsServiceLive, type ConnectionsServiceTag } from './services/connections-service';
import {
  DaemonControlServiceLive,
  DaemonControlServiceTag,
} from './services/daemon-control-service';
import {
  DaemonLinkClaimServiceLive,
  type DaemonLinkClaimServiceTag,
} from './services/daemon-link-claim-service';
import { DaemonReleaseStoreLive } from './services/daemon-release-store';
import {
  DataRequestServiceLive,
  type DataRequestServiceTag,
} from './services/data-request-service';
import {
  DeviceEventsServiceLive,
  type DeviceEventsServiceTag,
} from './services/device-events-service';
import { DeviceServiceLive, type DeviceServiceTag } from './services/device-service';
import {
  EdgeRegistryServiceLive,
  type EdgeRegistryServiceTag,
} from './services/edge-registry-service';
import { HealthServiceLive, type HealthServiceTag } from './services/health-service';
import { KeyServiceLive, type KeyServiceTag } from './services/key-service';
import {
  KeyboardSettingsServiceLive,
  type KeyboardSettingsServiceTag,
} from './services/keyboard-settings-service';
import {
  NotificationOutboxServiceLive,
  type NotificationOutboxServiceTag,
} from './services/notification-outbox-service';
import {
  PushNotificationServiceLive,
  type PushNotificationServiceTag,
} from './services/push-notification-service';
import { RateLimitServiceLive, type RateLimitServiceTag } from './services/rate-limit-service';
import {
  RealtimeCoordinationServiceLive,
  type RealtimeCoordinationServiceTag,
} from './services/realtime-coordination-service';
import { RedisServiceLive, RedisServiceTag } from './services/redis-service';
import { RoomWaitlistServiceLive, type RoomWaitlistServiceTag } from './services/room-waitlist';
import { RybbitReporterLive, type RybbitReporterTag } from './services/rybbit-reporter';
import {
  SecretProfileServiceLive,
  type SecretProfileServiceTag,
} from './services/secret-profile-service';
import {
  SessionIssuanceServiceLive,
  type SessionIssuanceServiceTag,
} from './services/session-issuance-service';
import { SessionServiceLive, type SessionServiceTag } from './services/session-service';

const RealtimeCoordinationResolvedLive = RealtimeCoordinationServiceLive.pipe(
  Layer.provideMerge(RedisServiceLive),
);

const NotificationOutboxResolvedLive = NotificationOutboxServiceLive.pipe(
  Layer.provideMerge(RealtimeCoordinationResolvedLive),
  Layer.provideMerge(RedisServiceLive),
);

const AuthServiceResolvedLive = AuthServiceLive.pipe(
  Layer.provideMerge(NotificationOutboxResolvedLive),
  Layer.provideMerge(RedisServiceLive),
);

const CoreServicesLive = Layer.mergeAll(
  AuthServiceResolvedLive,
  BrowserPresenceServiceLive.pipe(Layer.provideMerge(RedisServiceLive)),
  BoxHostServiceLive,
  DaemonLinkClaimServiceLive.pipe(Layer.provideMerge(NotificationOutboxResolvedLive)),
  DeviceServiceLive.pipe(Layer.provideMerge(NotificationOutboxResolvedLive)),
);

const EdgeRegistryResolvedLive = EdgeRegistryServiceLive.pipe(Layer.provideMerge(RedisServiceLive));

const RateLimitServiceResolvedLive = RateLimitServiceLive.pipe(
  Layer.provideMerge(RedisServiceLive),
);

const SessionIssuanceResolvedLive = SessionIssuanceServiceLive.pipe(
  Layer.provideMerge(RedisServiceLive),
);

const DeviceEventsServiceResolvedLive = DeviceEventsServiceLive.pipe(
  Layer.provideMerge(RealtimeCoordinationResolvedLive),
);

const DaemonControlServiceResolvedLive = DaemonControlServiceLive.pipe(
  Layer.provideMerge(DaemonReleaseStoreLive),
  Layer.provideMerge(RealtimeCoordinationResolvedLive),
  Layer.provideMerge(EdgeRegistryResolvedLive),
  Layer.provideMerge(CoreServicesLive),
);

// Compose here so the daemon control layer can use the plain account read
// without importing a layer that depends on daemon control itself.
const AccountTelemetryServiceResolvedLive = Layer.effect(
  AccountTelemetryServiceTag,
  Effect.gen(function* () {
    const db = yield* DatabaseService;
    const control = yield* DaemonControlServiceTag;
    const redis = yield* RedisServiceTag;
    return createAccountTelemetryService(db, control, redis);
  }),
).pipe(Layer.provideMerge(DaemonControlServiceResolvedLive), Layer.provideMerge(RedisServiceLive));

const PushNotificationServiceResolvedLive = PushNotificationServiceLive.pipe(
  Layer.provideMerge(CoreServicesLive),
);

const BillingServiceResolvedLive = BillingServiceLive.pipe(
  Layer.provideMerge(RedisServiceLive),
  Layer.provideMerge(BoxHostServiceLive),
);

const ApplicationServicesLive = Layer.mergeAll(
  HealthServiceLive,
  KeyboardSettingsServiceLive,
  AccountTelemetryServiceResolvedLive,
  BillingServiceResolvedLive,
  RoomWaitlistServiceLive.pipe(Layer.provideMerge(BoxHostServiceLive)),
  RybbitReporterLive,
  BoxSnapshotServiceLive.pipe(Layer.provideMerge(CoreServicesLive)),
  DataRequestServiceLive.pipe(
    Layer.provideMerge(BillingServiceResolvedLive),
    Layer.provideMerge(CoreServicesLive),
  ),
  SecretProfileServiceLive.pipe(Layer.provideMerge(DaemonControlServiceResolvedLive)),
  ConnectionsServiceLive.pipe(Layer.provideMerge(DaemonControlServiceResolvedLive)),
  CoreServicesLive,
  RealtimeCoordinationResolvedLive,
  EdgeRegistryResolvedLive,
  DeviceEventsServiceResolvedLive,
  PushNotificationServiceResolvedLive,
  DaemonControlServiceResolvedLive,
  RateLimitServiceResolvedLive,
  SessionIssuanceResolvedLive,
);

const ServerLive = SessionServiceLive.pipe(
  Layer.provideMerge(ApplicationServicesLive),
  // Every key the server uses stays in merkur-keyd; startup fails when it is unreachable.
  Layer.provideMerge(KeyServiceLive),
  Layer.provideMerge(DatabaseLive),
  // Between the services and the config/logger it depends on. Layers finalize
  // in reverse, so the OTLP exporters flush after every service that can still
  // emit a span, and the stdout logger is already installed when the OTLP
  // logger merges itself on top of it.
  Layer.provideMerge(TelemetryLive),
  Layer.provideMerge(
    ServerConfigLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(OpaqueWebBuildPin, process.env.MERKUR_OPAQUE_WEB_BUILD_PUBLIC_KEY),
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ ...process.env }, { preserveEmptyStrings: true }),
          ),
        ),
      ),
    ),
  ),
  Layer.provideMerge(MerkurLoggerLayer),
);

export type ServerRuntimeContext =
  | ServerConfigService
  | DatabaseService
  | AccountTelemetryServiceTag
  | AuthServiceTag
  | BillingServiceTag
  | BrowserPresenceServiceTag
  | BoxHostServiceTag
  | BoxSnapshotServiceTag
  | DataRequestServiceTag
  | SecretProfileServiceTag
  | ConnectionsServiceTag
  | DaemonControlServiceTag
  | DaemonLinkClaimServiceTag
  | DeviceEventsServiceTag
  | DeviceServiceTag
  | EdgeRegistryServiceTag
  | HealthServiceTag
  | KeyServiceTag
  | KeyboardSettingsServiceTag
  | NotificationOutboxServiceTag
  | PushNotificationServiceTag
  | RateLimitServiceTag
  | RealtimeCoordinationServiceTag
  | RedisServiceTag
  | RoomWaitlistServiceTag
  | RybbitReporterTag
  | SessionIssuanceServiceTag
  | SessionServiceTag;

export const serverRuntime = ManagedRuntime.make(ServerLive);

export function runServerProgram<A, E, R extends ServerRuntimeContext>(
  program: Effect.Effect<A, E, R>,
  options?: Effect.RunOptions,
): Promise<A> {
  return serverRuntime.runPromise(program, options);
}
