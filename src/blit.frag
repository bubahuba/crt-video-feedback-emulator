#version 300 es
precision highp float;

uniform sampler2D uTex;
uniform float uBwOverlay;
// Display width/height; <= 0 samples 1:1. Square sim → cover-style crop on non-square screens.
uniform float uDestAspect;

in vec2 vUv;
out vec4 fragColor;

vec2 coverUv(vec2 uv, float destAspect) {
  // Square texture (1:1) → cover a W×H viewport (destAspect = W/H).
  if (destAspect > 1.0) {
    uv.y = (uv.y - 0.5) / destAspect + 0.5;
  } else if (destAspect < 1.0) {
    uv.x = (uv.x - 0.5) * destAspect + 0.5;
  }
  return uv;
}

void main() {
  vec2 uv = uDestAspect > 0.0 ? coverUv(vUv, uDestAspect) : vUv;
  vec3 col = texture(uTex, uv).rgb;
  if (uBwOverlay > 0.5) {
    float l = dot(col, vec3(0.299, 0.587, 0.114));
    col = vec3(l);
    col = (col - 0.5) * 1.42 + 0.5;
    col = max(col - 0.015, 0.0);
  }
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}