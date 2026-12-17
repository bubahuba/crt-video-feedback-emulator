#version 300 es
precision highp float;

uniform sampler2D uTex;
uniform float uBwOverlay;

in vec2 vUv;
out vec4 fragColor;

void main() {
  vec3 col = texture(uTex, vUv).rgb;
  if (uBwOverlay > 0.5) {
    float l = dot(col, vec3(0.299, 0.587, 0.114));
    col = vec3(l);
    col = (col - 0.5) * 1.42 + 0.5;
    col = max(col - 0.015, 0.0);
  }
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}