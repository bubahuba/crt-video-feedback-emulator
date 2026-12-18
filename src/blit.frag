#version 300 es
precision highp float;

uniform sampler2D uTex;
// 0–3 base: full, red, green, blue; 4–7 same with invert (black stays black)
uniform float uColorMode;
uniform float uDestAspect;

in vec2 vUv;
out vec4 fragColor;

vec2 coverUv(vec2 uv, float destAspect) {
  if (destAspect > 1.0) {
    uv.y = (uv.y - 0.5) / destAspect + 0.5;
  } else if (destAspect < 1.0) {
    uv.x = (uv.x - 0.5) * destAspect + 0.5;
  }
  return uv;
}

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

float desaturateLuma(float L) {
  L = clamp(L, 0.0, 1.0);
  L = max(L - 0.04, 0.0) / 0.96;
  L = (L - 0.5) * 2.2 + 0.5;
  L = clamp(L, 0.0, 1.0);
  L = pow(L, 0.82);
  L = 1.0 - pow(1.0 - L, 1.18);
  return clamp(L, 0.0, 1.0);
}

vec3 bwTone(vec3 gray) {
  return vec3(desaturateLuma(gray.r));
}

vec3 invertKeepBlack(vec3 col) {
  float L = luma(col);
  // Crush feedback grain / lifted B/W mids — only invert real picture content.
  if (L < 0.14) return vec3(0.0);

  vec3 lifted = max(col - 0.14, 0.0) / 0.86;
  vec3 inv = vec3(1.0) - lifted;
  float w = smoothstep(0.14, 0.3, L);
  inv *= w;
  if (luma(inv) < 0.06) return vec3(0.0);
  return inv;
}

vec3 applyBaseColorMode(vec3 col, float base) {
  if (base < 0.5) return col;

  vec3 gray = vec3(luma(col));
  gray = bwTone(gray);

  if (base < 1.5) {
    float r = max(0.0, col.r - max(col.g, col.b));
    return clamp(gray + vec3(r, 0.0, 0.0), 0.0, 1.0);
  }
  if (base < 2.5) {
    float g = max(0.0, col.g - max(col.r, col.b));
    return clamp(gray + vec3(0.0, g, 0.0), 0.0, 1.0);
  }
  float b = max(0.0, col.b - max(col.r, col.g));
  return clamp(gray + vec3(0.0, 0.0, b), 0.0, 1.0);
}

vec3 applyColorMode(vec3 col, float mode) {
  float base = mod(mode, 4.0);
  col = applyBaseColorMode(col, base);
  if (mode >= 3.5) col = invertKeepBlack(col);
  return col;
}

void main() {
  vec2 uv = uDestAspect > 0.0 ? coverUv(vUv, uDestAspect) : vUv;
  vec3 col = texture(uTex, uv).rgb;
  col = applyColorMode(col, uColorMode);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}