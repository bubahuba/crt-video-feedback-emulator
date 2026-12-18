#version 300 es
precision highp float;

uniform vec2 uTexSize;

in vec2 vUv;
out vec4 fragColor;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 px = vUv * uTexSize;
  float triad = floor(px.x);
  vec3 phosphor =
    mod(triad, 3.0) < 1.0
      ? vec3(1.0, 0.0, 0.0)
      : mod(triad, 3.0) < 2.0
        ? vec3(0.0, 1.0, 0.0)
        : vec3(0.0, 0.0, 1.0);

  vec3 grain =
    vec3(hash(px), hash(px + 19.17), hash(px + 53.91)) * 0.045;
  vec3 col = phosphor * 0.018 + grain;
  fragColor = vec4(col, 1.0);
}