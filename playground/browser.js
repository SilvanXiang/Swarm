export const setImmediate = queueMicrotask;
export const Buffer = { byteLength: value => new TextEncoder().encode(value).length };
