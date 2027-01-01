/*
 * Krypton runtime helpers (v0.5.1 + Stage 3 drops).
 *
 * This is the small native support code linked into programs built with
 * either backend. It intentionally contains only auditable, standard
 * functionality:
 *
 *   - SHA-256 (FIPS 180-4) and kr_sha256_hex, which returns a malloc'ed
 *     lowercase hex digest with owned=1; generated code destroys it
 *     deterministically via kr_drop_string once its owner dies
 *     (Stage 3). Only the out-of-memory fallback returns a static
 *     empty string (owned=0).
 *   - Single-evaluation min/max/abs helpers for the C backend.
 *
 * No cryptographic primitives beyond the standardized SHA-256 are
 * implemented here, and nothing in this file invents an algorithm.
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

/* Length-aware string value (v0.5.1 + Stage 3): identical layout to
 * the typedef emitted into generated C. `len` is the exact byte
 * count, so embedded NUL bytes are ordinary data. `owned` is nonzero
 * iff `ptr` is a uniquely-owned heap buffer that kr_drop_string may
 * free (literals and the OOM fallback are static, owned=0). */
typedef struct { const char *ptr; size_t len; int owned; } kr_string;

kr_string kr_sha256_hex(kr_string input);
/* Pointer-ABI form for LLVM IR callers: at 24 bytes kr_string is
 * MEMORY-class in the SysV C ABI (stack + sret), which a bare LLVM
 * declaration does not reproduce without byval/sret attributes.
 * The _p form passes pointers, which both ABIs agree on. */
void kr_sha256_hex_p(const kr_string *input, kr_string *out);
long long kr_abs_i64(long long x);
long long kr_min_i64(long long a, long long b);
long long kr_max_i64(long long a, long long b);
double kr_min_f64(double a, double b);
double kr_max_f64(double a, double b);

long long kr_abs_i64(long long x) {
    /* INT64_MIN has no positive counterpart; two's-complement wrap (the
       build passes -fwrapv) keeps this defined and matches LLVM. */
    return x < 0 ? -x : x;
}

long long kr_min_i64(long long a, long long b) { return a < b ? a : b; }
long long kr_max_i64(long long a, long long b) { return a > b ? a : b; }
double kr_min_f64(double a, double b) { return a < b ? a : b; }
double kr_max_f64(double a, double b) { return a > b ? a : b; }

/* ---------------- SHA-256 (FIPS 180-4) ---------------- */

static const uint32_t KR_K[64] = {
    0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u,
    0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
    0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
    0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
    0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
    0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
    0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u,
    0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
    0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
    0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
    0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u,
    0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
    0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u,
    0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
    0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
    0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u,
};

#define KR_ROTR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void kr_sha256_block(uint32_t state[8], const unsigned char block[64]) {
    uint32_t w[64];
    for (int i = 0; i < 16; i++) {
        w[i] = ((uint32_t)block[i * 4] << 24) | ((uint32_t)block[i * 4 + 1] << 16)
             | ((uint32_t)block[i * 4 + 2] << 8) | (uint32_t)block[i * 4 + 3];
    }
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = KR_ROTR(w[i - 15], 7) ^ KR_ROTR(w[i - 15], 18) ^ (w[i - 15] >> 3);
        uint32_t s1 = KR_ROTR(w[i - 2], 17) ^ KR_ROTR(w[i - 2], 19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
    uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
    for (int i = 0; i < 64; i++) {
        uint32_t s1 = KR_ROTR(e, 6) ^ KR_ROTR(e, 11) ^ KR_ROTR(e, 25);
        uint32_t ch = (e & f) ^ (~e & g);
        uint32_t temp1 = h + s1 + ch + KR_K[i] + w[i];
        uint32_t s0 = KR_ROTR(a, 2) ^ KR_ROTR(a, 13) ^ KR_ROTR(a, 22);
        uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
        uint32_t temp2 = s0 + maj;
        h = g; g = f; f = e; e = d + temp1;
        d = c; c = b; b = a; a = temp1 + temp2;
    }
    state[0] += a; state[1] += b; state[2] += c; state[3] += d;
    state[4] += e; state[5] += f; state[6] += g; state[7] += h;
}

kr_string kr_sha256_hex(kr_string input) {
    static const char hexdigits[] = "0123456789abcdef";
    uint32_t state[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u,
    };
    /* Hash exactly input.len bytes (embedded NULs included). */
    const unsigned char *data = (const unsigned char *)(input.ptr != NULL ? input.ptr : "");
    size_t len = input.ptr != NULL ? input.len : 0;
    size_t offset = 0;
    while (len - offset >= 64) {
        kr_sha256_block(state, data + offset);
        offset += 64;
    }
    unsigned char tail[128];
    size_t tail_len = len - offset;
    memcpy(tail, data + offset, tail_len);
    tail[tail_len++] = 0x80u;
    if (tail_len > 56) {
        while (tail_len < 64) tail[tail_len++] = 0;
        kr_sha256_block(state, tail);
        tail_len = 0;
    }
    while (tail_len < 56) tail[tail_len++] = 0;
    uint64_t bit_len = (uint64_t)len * 8u;
    for (int i = 7; i >= 0; i--) {
        tail[tail_len++] = (unsigned char)((bit_len >> (i * 8)) & 0xffu);
    }
    kr_sha256_block(state, tail);

    char *out = (char *)malloc(65);
    if (out == NULL) {
        kr_string empty;
        empty.ptr = "";
        empty.len = 0;
        empty.owned = 0;
        return empty;
    }
    for (int i = 0; i < 8; i++) {
        for (int j = 7; j >= 0; j--) {
            out[i * 8 + (7 - j)] = hexdigits[(state[i] >> (j * 4)) & 0xfu];
        }
    }
    out[64] = '\0';
    {
        kr_string result;
        result.ptr = out;
        result.len = 64;
        result.owned = 1;
        return result;
    }
}

void kr_sha256_hex_p(const kr_string *input, kr_string *out) {
    *out = kr_sha256_hex(*input);
}
