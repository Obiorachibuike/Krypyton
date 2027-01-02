import { Program } from "./ast";
import { checkProgram } from "./semantic";
import { lowerCheckedKir } from "./kir";
import { emitCFromKir } from "./kirC";

/**
 * C11 backend entry point. Since Stage 5 the C code is generated
 * from the verified KIR module (src/kirC.ts); this module keeps
 * the check + KRY0002 gate and the shared runtime/channel snippets
 * the KIR generator reuses. See BACKENDS.md.
 */

export function emitC(
  program: Program,
  profile: "minimal" | "standard" = "standard",
  optimization: "debug" | "release" = "debug",
): string {
  checkProgram(program, { runtimeProfile: profile });
  // KIR gate: invalid IR never reaches codegen (KRY0002). `release`
  // additionally runs the KIR optimiser (and re-verifies) before C
  // generation; Clang -O2 finishes the job at build time.
  return emitCFromKir(lowerCheckedKir(program, optimization), profile);
}

export function chanImplLines(elem: string): string[] {
  const ct = elem === "i64" ? "long long" : elem === "f64" ? "double" : "bool";
  return [
    `typedef struct kr_chan_${elem} { pthread_mutex_t mu; pthread_cond_t not_empty; ${ct} *data; size_t head; size_t count; size_t cap; } kr_chan_${elem};`,
    `static kr_chan_${elem} *kr_chan_new_${elem}(void) {`,
    `  kr_chan_${elem} *ch = (kr_chan_${elem} *)malloc(sizeof(kr_chan_${elem}));`,
    `  pthread_mutex_init(&ch->mu, NULL);`,
    `  pthread_cond_init(&ch->not_empty, NULL);`,
    `  ch->cap = 16; ch->head = 0; ch->count = 0;`,
    `  ch->data = (${ct} *)malloc(sizeof(${ct}) * ch->cap);`,
    `  return ch;`,
    `}`,
    `static void kr_chan_send_${elem}(kr_chan_${elem} *ch, ${ct} v) {`,
    `  pthread_mutex_lock(&ch->mu);`,
    `  if (ch->count == ch->cap) {`,
    `    size_t ncap = ch->cap * 2;`,
    `    ${ct} *nd = (${ct} *)malloc(sizeof(${ct}) * ncap);`,
    `    for (size_t i = 0; i < ch->count; i++) nd[i] = ch->data[(ch->head + i) % ch->cap];`,
    `    free(ch->data); ch->data = nd; ch->cap = ncap; ch->head = 0;`,
    `  }`,
    `  ch->data[(ch->head + ch->count) % ch->cap] = v;`,
    `  ch->count++;`,
    `  pthread_cond_signal(&ch->not_empty);`,
    `  pthread_mutex_unlock(&ch->mu);`,
    `}`,
    `static ${ct} kr_chan_recv_${elem}(kr_chan_${elem} *ch) {`,
    `  pthread_mutex_lock(&ch->mu);`,
    `  while (ch->count == 0) pthread_cond_wait(&ch->not_empty, &ch->mu);`,
    `  ${ct} v = ch->data[ch->head];`,
    `  ch->head = (ch->head + 1) % ch->cap;`,
    `  ch->count--;`,
    `  pthread_mutex_unlock(&ch->mu);`,
    `  return v;`,
    `}`,
    ``,
  ];
}

/**
 * Inline length-aware string runtime (v0.5.1 + Stage 3 drops).
 * Strings are (pointer, byte-length, owned) triples — never
 * NUL-terminated C strings — so embedded NUL bytes survive every
 * operation. Heap buffers (concatenation, indexing, slicing, sha256)
 * are malloc'ed with owned=1; literals point at static storage with
 * owned=0 and are never freed. Indexing/slicing allocate owned
 * copies (Stage 3: views would dangle once the source is dropped).
 * kr_drop_string frees owned buffers and zeroes the value, making
 * destruction idempotent. Out-of-range code-point indices abort
 * with a diagnostic.
 */export function stringRuntimeLines(): string[] {
  return [
    "static inline size_t kr_utf8_consumed(const char *p, size_t remaining) {",
    "  unsigned char c = (unsigned char)p[0];",
    "  size_t n = c < 0x80 ? 1 : (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : (c & 0xF8) == 0xF0 ? 4 : 1;",
    "  return n <= remaining ? n : remaining;",
    "}",
    "static inline kr_string kr_str_concat(kr_string a, kr_string b) {",
    "  kr_string r;",
    "  char *buf = (char *)malloc(a.len + b.len + 1);",
    "  if (!buf) { fprintf(stderr, \"Krypton runtime error: out of memory\\n\"); abort(); }",
    "  memcpy(buf, a.ptr, a.len);",
    "  memcpy(buf + a.len, b.ptr, b.len);",
    "  buf[a.len + b.len] = '\\0';",
    "  r.ptr = buf; r.len = a.len + b.len; r.owned = 1;",
    "  return r;",
    "}",
    "static inline void kr_drop_string(kr_string *s) {",
    "  if (s->owned && s->ptr) free((void *)s->ptr);",
    "  s->ptr = \"\"; s->len = 0; s->owned = 0;",
    "}",
    "static inline long long kr_check_i64_range(long long v, long long lo, long long hi) {",
    "  if (v < lo || v > hi) { fprintf(stderr, \"Krypton runtime error: integer %lld outside refined range [%lld, %lld]\\n\", v, lo, hi); abort(); }",
    "  return v;",
    "}",
    "static inline int kr_str_eq(kr_string a, kr_string b) {",
    "  return a.len == b.len && (a.len == 0 || memcmp(a.ptr, b.ptr, a.len) == 0);",
    "}",
    "static inline long long kr_str_chars(kr_string s) {",
    "  long long count = 0; size_t off = 0;",
    "  while (off < s.len) { off += kr_utf8_consumed(s.ptr + off, s.len - off); count++; }",
    "  return count;",
    "}",
    "static inline kr_string kr_str_at(kr_string s, long long idx) {",
    "  long long cur = 0; size_t off = 0;",
    "  while (off < s.len) {",
    "    size_t n = kr_utf8_consumed(s.ptr + off, s.len - off);",
    "    if (cur == idx) { char *buf = (char *)malloc(n + 1); if (!buf) { fprintf(stderr, \"Krypton runtime error: out of memory\\n\"); abort(); } memcpy(buf, s.ptr + off, n); buf[n] = '\\0'; kr_string r; r.ptr = buf; r.len = n; r.owned = 1; return r; }",
    "    off += n; cur++;",
    "  }",
    "  fprintf(stderr, \"Krypton runtime error: string index out of bounds\\n\");",
    "  abort();",
    "}",
    "static inline kr_string kr_str_slice(kr_string s, long long start, long long end) {",
    "  long long total = kr_str_chars(s);",
    "  if (start < 0 || end < start || end > total) {",
    "    fprintf(stderr, \"Krypton runtime error: string slice out of bounds\\n\");",
    "    abort();",
    "  }",
    "  size_t offA = 0, offB = 0; long long cur = 0;",
    "  while (offA < s.len && cur < start) { offA += kr_utf8_consumed(s.ptr + offA, s.len - offA); cur++; }",
    "  offB = offA; cur = start;",
    "  while (offB < s.len && cur < end) { offB += kr_utf8_consumed(s.ptr + offB, s.len - offB); cur++; }",
    "  { size_t n = offB - offA; char *buf = (char *)malloc(n + 1); if (!buf) { fprintf(stderr, \"Krypton runtime error: out of memory\\n\"); abort(); } memcpy(buf, s.ptr + offA, n); buf[n] = '\\0'; kr_string r; r.ptr = buf; r.len = n; r.owned = 1; return r; }",
    "}",
    "",
  ];
}

