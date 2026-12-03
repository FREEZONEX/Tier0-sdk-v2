import { client, createClient, StreamRequestError, StreamRequestResultUnknownError, type StreamMessage } from '../src/index.js';

const knownRequestError = new StreamRequestError('conflict', { errorCode: 'IDEMPOTENCY_CONFLICT' });
const unknownRequestError = new StreamRequestResultUnknownError({ errorCode: 'STREAM_REQUEST_RESULT_UNKNOWN' });
const baseUnknownFlag: boolean = knownRequestError.outcomeUnknown;
const unknownFlag: true = unknownRequestError.outcomeUnknown;
const upcastUnknownError: StreamRequestError = unknownRequestError;
void [baseUnknownFlag, unknownFlag, upcastUnknownError.outcomeUnknown];

const request = client.streams.requests.use<{ value: number }, { accepted: boolean }>({ code: 'pump.start' });
void request.invoke({ value: 1 });
void request.describe().then(metadata => {
  const effect: 'read' | 'write' | undefined = metadata.sideEffect;
  const policy: 'none' | 'optional' | 'required' | undefined = metadata.idempotency;
  void [effect, policy];
});
void request.invoke({ value: 1 }, { idempotencyKey: 'one-intent' }).then(result => {
  const status: 'completed' = result.status;
  void status;
  const accepted: boolean = result.result.accepted;
  return accepted;
});
const entry = client.streams.requests.use<{ orderId: string }, { accepted: boolean }>({ stream: 'orders', entry: 'approve' });
void entry.invoke({ orderId: 'o-1' }).then(result => result.result.accepted);
// @ts-expect-error A selector names either a code or a stream entry, not both.
client.streams.requests.use({ code: 'pump.start', stream: 'orders', entry: 'approve' });
// @ts-expect-error A stream selector needs its entry.
client.streams.requests.use({ stream: 'orders' });
const topic = createClient().streams.messages.use<{ text: string }>({ topic: 'chat/room' });
void topic.publish({ text: 'hello' });
void topic.subscribe((message: StreamMessage<{ text: string }>) => { message.payload.text.toUpperCase(); })
  .then(subscription => subscription.dispose());

// @ts-expect-error Retired control runtime surface must not exist.
client.controls;
// @ts-expect-error Physical subjects are not public selector configuration.
client.streams.messages.use({ topic: 'chat', publishSubject: 'raw.subject' });
// @ts-expect-error Broker credentials are issued per connection, never configured.
createClient({ userJwt: 'secret' });
// @ts-expect-error Caller cannot choose a deployment version.
request.invoke({ value: 1 }, { deploymentVersion: '2' });
// @ts-expect-error No write retry option.
request.invoke({ value: 1 }, { retry: true });
// @ts-expect-error Generic payload shape is preserved.
topic.publish({ other: true });

// @ts-expect-error Retired v2 request aliases are absent; use streams.requests.
client.uns.controlInvoke({ code: 'pump.start', input: {} });
// @ts-expect-error Retired root control types must not be exported.
type RetiredControl = import('../src/index.js').ControlHandle;

// @ts-expect-error Renaming the v2 route must not restore a second request entry.
client.uns.streamRequestInvoke({ code: 'pump.start', input: {} });
// @ts-expect-error Renamed v2 discovery is also exclusively streams.requests.
client.uns.streamRequestDiscover({});
// @ts-expect-error Renamed v2 describe is also exclusively streams.requests.
client.uns.streamRequestDescribe({ code: 'pump.start' });
