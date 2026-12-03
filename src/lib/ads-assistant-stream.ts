// Shared by the assistant route and the chat: appended to the streamed answer
// when it was cut off mid-way, followed by the reason. NUL never appears in
// model text, so it can't be mistaken for part of an answer.
export const STREAM_ERROR_MARK = "\u0000ERR:";
