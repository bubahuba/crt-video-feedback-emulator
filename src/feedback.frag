#version 300 es
precision highp float;

uniform sampler2D uPrev;
uniform float uZoom;
uniform float uTiltRad;
uniform vec2 uLookAt;
uniform float uDecay;
uniform float uContrast;
uniform float uHueShift;
uniform float uRgbSplit;
uniform float uRgbSplitAmt;
uniform float uPhosphorSplit;
uniform float uNoise;
uniform float uGain;
uniform float uTime;

in vec2 vUv;
out vec4 fragColor;

vec2 warpUv(vec2 uv) {
  vec2 center = vec2(0.5) + uLookAt;
  vec2 p = (uv - center) / uZoom;
  if (abs(uTiltRad) > 1e-6) {
    float c = cos(uTiltRad);
    float s = sin(uTiltRad);
    p = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
  }
  return p + center;
}

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

vec3 applyContrastHue(vec3 rgb) {
  rgb = (rgb - 0.5) * uContrast + 0.5;
  vec3 hsv = rgb2hsv(clamp(rgb, 0.0, 1.0));
  hsv.x = fract(hsv.x + uHueShift);
  return hsv2rgb(hsv);
}

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7)) + uTime) * 43758.5453);
}

vec3 sampleChromatic(vec2 baseUv) {
  vec2 dir = normalize(baseUv - 0.5 - uLookAt + 1.0e-5);
  float camSplit = uRgbSplit * uRgbSplitAmt;
  vec2 ph = vec2(uPhosphorSplit, 0.0);
  float r = texture(uPrev, baseUv + dir * camSplit + ph).r;
  float g = texture(uPrev, baseUv).g;
  float b = texture(uPrev, baseUv - dir * camSplit - ph).b;
  return vec3(r, g, b);
}

void main() {
  vec3 prev = texture(uPrev, vUv).rgb;
  vec3 persisted = prev * uDecay;

  vec2 srcUv = warpUv(vUv);
  bool inside = srcUv.x >= 0.0 && srcUv.x <= 1.0 && srcUv.y >= 0.0 && srcUv.y <= 1.0;

  vec3 incoming = vec3(0.0);
  if (inside) {
    incoming = applyContrastHue(sampleChromatic(srcUv));
    // Smear along the same warp path; mixing at vUv added false rotation at tilt 0.
    vec3 smear = texture(uPrev, srcUv).rgb;
    incoming = mix(incoming, smear, 0.08);
  }

  float prevLuma = dot(prev, vec3(0.333));
  float dim = 1.0 - clamp(prevLuma, 0.0, 1.0);
  vec2 nUv = vUv * 1920.0;
  vec3 n =
    vec3(hash(nUv), hash(nUv + 19.17), hash(nUv + 53.91)) *
    uNoise *
    (1.0 + dim * 2.5);
  vec3 col = persisted + incoming * uGain + n;
  float luma = dot(col, vec3(0.299, 0.587, 0.114));
  col /= 1.0 + max(0.0, luma - 0.62) * 5.0;

  col = max(col - 0.01, 0.0);

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}