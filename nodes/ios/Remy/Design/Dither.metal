#include <metal_stdlib>
#include <SwiftUI/SwiftUI_Metal.h>
using namespace metal;

// Home's dither band (nodes/mac/Home/src/components/home-dither.tsx), which
// draws React Bits' Dither (https://reactbits.dev/backgrounds/dither, MIT +
// Commons Clause, David Haz). This is its wave field and its 8x8 Bayer
// palette pass, ported from GLSL with Home's settings: the website's logo
// palette, waveSpeed 0.03, waveFrequency 2.4, waveAmplitude 0.32,
// brightness 0.18, scale 3.2, five colours.

static float4 mod289(float4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
static float4 permute(float4 x) { return mod289(((x * 34.0) + 1.0) * x); }
static float4 taylorInvSqrt(float4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
static float2 fade(float2 t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }

static float cnoise(float2 P) {
    float4 Pi = floor(P.xyxy) + float4(0.0, 0.0, 1.0, 1.0);
    float4 Pf = fract(P.xyxy) - float4(0.0, 0.0, 1.0, 1.0);
    Pi = mod289(Pi);
    float4 ix = Pi.xzxz;
    float4 iy = Pi.yyww;
    float4 fx = Pf.xzxz;
    float4 fy = Pf.yyww;
    float4 i = permute(permute(ix) + iy);
    float4 gx = fract(i * (1.0 / 41.0)) * 2.0 - 1.0;
    float4 gy = abs(gx) - 0.5;
    float4 tx = floor(gx + 0.5);
    gx = gx - tx;
    float2 g00 = float2(gx.x, gy.x);
    float2 g10 = float2(gx.y, gy.y);
    float2 g01 = float2(gx.z, gy.z);
    float2 g11 = float2(gx.w, gy.w);
    float4 norm = taylorInvSqrt(float4(dot(g00, g00), dot(g01, g01), dot(g10, g10), dot(g11, g11)));
    g00 *= norm.x;
    g01 *= norm.y;
    g10 *= norm.z;
    g11 *= norm.w;
    float n00 = dot(g00, float2(fx.x, fy.x));
    float n10 = dot(g10, float2(fx.y, fy.y));
    float n01 = dot(g01, float2(fx.z, fy.z));
    float n11 = dot(g11, float2(fx.w, fy.w));
    float2 fadeXY = fade(Pf.xy);
    float2 nx = mix(float2(n00, n01), float2(n10, n11), fadeXY.x);
    return 2.3 * mix(nx.x, nx.y, fadeXY.y);
}

static float fbm(float2 p) {
    float value = 0.0;
    float amp = 1.0;
    for (int i = 0; i < 4; i++) {
        value += amp * abs(cnoise(p));
        p *= 2.4;
        amp *= 0.32;
    }
    return value;
}

constant float bayer8[64] = {
    0.0 / 64.0, 48.0 / 64.0, 12.0 / 64.0, 60.0 / 64.0, 3.0 / 64.0, 51.0 / 64.0, 15.0 / 64.0, 63.0 / 64.0,
    32.0 / 64.0, 16.0 / 64.0, 44.0 / 64.0, 28.0 / 64.0, 35.0 / 64.0, 19.0 / 64.0, 47.0 / 64.0, 31.0 / 64.0,
    8.0 / 64.0, 56.0 / 64.0, 4.0 / 64.0, 52.0 / 64.0, 11.0 / 64.0, 59.0 / 64.0, 7.0 / 64.0, 55.0 / 64.0,
    40.0 / 64.0, 24.0 / 64.0, 36.0 / 64.0, 20.0 / 64.0, 43.0 / 64.0, 27.0 / 64.0, 39.0 / 64.0, 23.0 / 64.0,
    2.0 / 64.0, 50.0 / 64.0, 14.0 / 64.0, 62.0 / 64.0, 1.0 / 64.0, 49.0 / 64.0, 13.0 / 64.0, 61.0 / 64.0,
    34.0 / 64.0, 18.0 / 64.0, 46.0 / 64.0, 30.0 / 64.0, 33.0 / 64.0, 17.0 / 64.0, 45.0 / 64.0, 29.0 / 64.0,
    10.0 / 64.0, 58.0 / 64.0, 6.0 / 64.0, 54.0 / 64.0, 9.0 / 64.0, 57.0 / 64.0, 5.0 / 64.0, 53.0 / 64.0,
    42.0 / 64.0, 26.0 / 64.0, 38.0 / 64.0, 22.0 / 64.0, 41.0 / 64.0, 25.0 / 64.0, 37.0 / 64.0, 21.0 / 64.0
};

[[ stitchable ]] half4 homeDither(float2 position, half4 color, float2 size, float time, float cellSize, float dark) {
    float2 cell = floor(position / cellSize);
    float2 uv = cell * cellSize / size - 0.5;
    uv.x *= size.x / size.y;
    float2 p = uv / 3.2;
    float f = fbm(p + fbm(p - time * 0.03));
    f = clamp(f + 0.18, 0.0, 1.0);
    int2 b = int2(fmod(cell, 8.0));
    float t = bayer8[b.y * 8 + b.x] - 0.25;
    float v = f + t / 4.0;
    v = clamp(v - mix(0.2, 0.0, smoothstep(0.45, 0.8, v)), 0.0, 1.0);
    int index = int(floor(v * 4.0 + 0.5));
    half3 palette[5] = {
        dark > 0.5 ? half3(0.114, 0.118, 0.133) : half3(1.0, 1.0, 1.0),
        half3(0.969, 0.518, 0.667),
        half3(0.910, 0.322, 0.384),
        half3(0.314, 0.494, 0.925),
        half3(0.722, 0.863, 0.212)
    };
    return half4(palette[clamp(index, 0, 4)], 1.0) * color.a;
}
