export const PROTOCOL = 3;
export const MAGIC = 0x5357524d;
export const HEADER = 20;
// The top timing bit identifies GPU result packets. The remaining bits hold microseconds.
export const RESULT_GPU_FLAG = 0x80000000;
export const RESULT_TIME_MASK = 0x7fffffff;
export const MAX_PAYLOAD = 64 * 1024 - HEADER;
export const PROBE_BYTES = 32 * 1024;
export const PROBE_MAGIC = 0x53575042;
