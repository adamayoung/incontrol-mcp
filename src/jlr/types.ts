/**
 * The JLR Data Hub client's interface. Sign-in code depends on `JlrAuth`, tools on `JlrApi`; both
 * can be faked in tests without HTTP. Every method rejects with a `JlrError`.
 */

/** A started device-code sign-in (RFC 8628). */
export interface DeviceAuthorization {
  /** Secret: hand it back to `pollDeviceToken`. */
  deviceCode: string;
  /** Secret PKCE verifier: hand it back to `pollDeviceToken` with the device code. */
  codeVerifier: string;
  /** The short code the user checks on JLR's page. */
  userCode: string;
  /** Where the user approves the sign-in, with the code filled in when JLR supplies that. */
  verificationUrl: string;
  expiresInSeconds: number;
  /** Wait at least this long between polls. */
  intervalSeconds: number;
}

export interface JlrTokens {
  accessToken: string;
  /** The one to use next. JLR may rotate it on refresh, so always keep the latest. */
  refreshToken: string;
  /** Lifetime of the access token. About 5 minutes in practice. */
  expiresInSeconds: number;
  /** Lifetime of the refresh token, when JLR gives one. Its device sign-ins seem not to. */
  refreshExpiresInSeconds?: number;
  /** VINs the token covers, upper-cased. Empty if it names none. Personal data: don't log them. */
  vins: readonly string[];
  /** Data categories the token covers, as JLR names them, e.g. `status`, `position`. */
  categories: readonly string[];
}

export type DevicePoll =
  | { status: 'pending' }
  /** Add 5 seconds to the polling interval. */
  | { status: 'slow_down' }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'ok'; tokens: JlrTokens };

/** JLR's OAuth server, for this server's one credential. */
export interface JlrAuth {
  startDeviceAuthorization(): Promise<DeviceAuthorization>;
  /** Ask once whether the user has approved the sign-in yet. */
  pollDeviceToken(
    device: Pick<DeviceAuthorization, 'deviceCode' | 'codeVerifier'>,
  ): Promise<DevicePoll>;
  /** Rejects with kind `auth` when the sign-in has ended and the user must reconnect. */
  refresh(refreshToken: string): Promise<JlrTokens>;
}

/** One reading, as JLR sent it: no unit conversion, and `"TRUE"` stays a string. */
export interface Signal {
  value: string | number | boolean;
  /** JLR's label, which isn't always right: the odometer says km but holds metres. */
  unit?: string;
  /** ISO 8601. When this reading was taken, if JLR dates it separately from the snapshot. */
  timestamp?: string;
}

/** The car's latest readings, by full signal name, e.g. `Vehicle.Powertrain.FuelSystem.Range`. */
export interface SignalSnapshot {
  /** ISO 8601. When the car last reported, which can be long before it was read. */
  reportedAt?: string;
  /** Only what the car sent: a missing signal means "not reported", never "off" or zero. */
  signals: ReadonlyMap<string, Signal>;
}

export interface Quantity {
  value: number;
  /** JLR's label, when it gives one. */
  unit?: string;
}

export interface Coordinates {
  latitude: number;
  longitude: number;
}

/** A completed journey. Anything JLR leaves out is missing here too. */
export interface Journey {
  id?: string;
  /** ISO 8601. */
  startTime?: string;
  /** ISO 8601. */
  endTime?: string;
  duration?: Quantity;
  distance?: Quantity;
  averageSpeed?: Quantity;
  startLocation?: Coordinates;
  endLocation?: Coordinates;
  energyUsed?: Quantity;
}

export interface JourneyQuery {
  /** From 0. JLR lists journeys oldest first, so the newest are on the last page. */
  page?: number;
  /** 1 to 100. */
  size?: number;
  /** Inclusive. */
  from?: Date;
  /** Inclusive. */
  to?: Date;
}

export interface JourneyPage {
  journeys: readonly Journey[];
  /** From 0. */
  page: number;
  /** At least this many: JLR may leave its counts out, and then a full page implies one more. */
  totalPages: number;
  /** Missing when JLR gives no count and this page can't tell. */
  totalJourneys?: number;
}

/** JLR's REST API, bound to one session's token and car. Read-only. */
export interface JlrApi {
  /** Make, model, year, fuel type and so on. Includes the VIN and number plate: don't show them. */
  getVehicle(): Promise<SignalSnapshot>;
  getStatus(): Promise<SignalSnapshot>;
  /** Rejects with `forbidden` until the car's user is declared at data.jlr.com. */
  getLocation(): Promise<SignalSnapshot>;
  listJourneys(query?: JourneyQuery): Promise<JourneyPage>;
}
