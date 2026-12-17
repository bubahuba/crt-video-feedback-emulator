/*{
	"DESCRIPTION": "Analog CRT video feedback. A square monitor is re-photographed by a virtual camera (zoom, tilt, pan), then cover-cropped to the frame. Decay, contrast, hue drift, tilt-linked RGB split, and noise keep the loop alive. Input feeds a layer or camera through that same camera. B/W Overlay is display-only. Clear wipes the loop and reseeds it.",
	"CREDIT": "CRT video feedback emulator by Peter Huba <hire@huba.sk>",
	"ISFVSN": "2.0",
	"CATEGORIES": [
		"Generator",
		"Video Delay"
	],
	"INPUTS": [
		{
			"NAME": "inputImage",
			"TYPE": "image",
			"LABEL": "Input"
		},
		{
			"NAME": "zoom",
			"TYPE": "float",
			"MIN": 0.5,
			"MAX": 2.0,
			"DEFAULT": 1.028,
			"LABEL": "Zoom"
		},
		{
			"NAME": "tilt",
			"TYPE": "float",
			"MIN": -180.0,
			"MAX": 180.0,
			"DEFAULT": 90.0,
			"LABEL": "Tilt"
		},
		{
			"NAME": "panX",
			"TYPE": "float",
			"MIN": -0.5,
			"MAX": 0.5,
			"DEFAULT": 0.0,
			"LABEL": "Pan X"
		},
		{
			"NAME": "panY",
			"TYPE": "float",
			"MIN": -0.5,
			"MAX": 0.5,
			"DEFAULT": 0.0,
			"LABEL": "Pan Y"
		},
		{
			"NAME": "decay",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 1.0,
			"DEFAULT": 0.9,
			"LABEL": "Decay"
		},
		{
			"NAME": "contrast",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 3.0,
			"DEFAULT": 1.32,
			"LABEL": "Contrast"
		},
		{
			"NAME": "hueSpeed",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 1.0,
			"DEFAULT": 0.108,
			"LABEL": "Hue Speed"
		},
		{
			"NAME": "rgbSplit",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 0.03,
			"DEFAULT": 0.004,
			"LABEL": "RGB Split"
		},
		{
			"NAME": "noiseLevel",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 0.15,
			"DEFAULT": 0.028,
			"LABEL": "Noise"
		},
		{
			"NAME": "gain",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 1.5,
			"DEFAULT": 0.33,
			"LABEL": "Gain"
		},
		{
			"NAME": "inputGain",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 1.5,
			"DEFAULT": 0.0,
			"LABEL": "Input Gain"
		},
		{
			"NAME": "bwOverlay",
			"TYPE": "bool",
			"DEFAULT": 0,
			"LABEL": "B/W Overlay"
		},
		{
			"NAME": "clearBuffer",
			"TYPE": "event",
			"LABEL": "Clear"
		}
	],
	"PASSES": [
		{
			"TARGET": "loopState",
			"PERSISTENT": true,
			"FLOAT": true,
			"WIDTH": "1.0",
			"HEIGHT": "1.0"
		},
		{
			"TARGET": "feedbackBuffer",
			"PERSISTENT": true,
			"FLOAT": true
		},
		{}
	]
}*/

const float kSmear = 0.08;
const float kBlackFloor = 0.01;
const float kKnee = 0.62;
const float kKneeGain = 5.0;

float minSide() {
	return min(RENDERSIZE.x, RENDERSIZE.y);
}

float destAspect() {
	return RENDERSIZE.x / max(RENDERSIZE.y, 1.0);
}

// Inscribed square monitor inside the full-frame buffer. UV 0-1 is that square.
vec2 squareToBuf(vec2 suv) {
	float side = minSide();
	vec2 origin = (RENDERSIZE - vec2(side)) * 0.5;
	return (origin + suv * side) / RENDERSIZE;
}

vec2 bufToSquare(vec2 uv) {
	float side = minSide();
	vec2 origin = (RENDERSIZE - vec2(side)) * 0.5;
	return (uv * RENDERSIZE - origin) / side;
}

vec2 screenToSquare(vec2 uv, float aspect) {
	if (aspect > 1.0) {
		uv.y = (uv.y - 0.5) / aspect + 0.5;
	} else if (aspect < 1.0) {
		uv.x = (uv.x - 0.5) * aspect + 0.5;
	}
	return uv;
}

vec2 squareToScreen(vec2 suv, float aspect) {
	if (aspect > 1.0) {
		suv.y = (suv.y - 0.5) * aspect + 0.5;
	} else if (aspect < 1.0) {
		suv.x = (suv.x - 0.5) / aspect + 0.5;
	}
	return suv;
}

bool inside01(vec2 uv) {
	return uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0;
}

vec2 warpUv(vec2 uv) {
	vec2 center = vec2(0.5) + vec2(panX, panY);
	vec2 p = (uv - center) / max(zoom, 0.001);
	float ang = radians(tilt);
	if (abs(ang) > 0.000001) {
		float c = cos(ang);
		float s = sin(ang);
		p = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
	}
	return p + center;
}

vec3 rgb2hsv(vec3 c) {
	vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
	vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
	vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
	float d = q.x - min(q.w, q.y);
	float e = 0.0000000001;
	return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
	vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
	vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
	return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

vec3 applyContrastHue(vec3 rgb, float hueShift) {
	rgb = (rgb - 0.5) * contrast + 0.5;
	vec3 hsv = rgb2hsv(clamp(rgb, 0.0, 1.0));
	hsv.x = fract(hsv.x + hueShift);
	return hsv2rgb(hsv);
}

float hash(vec2 p) {
	return fract(sin(dot(p, vec2(127.1, 311.7)) + fract(TIME) * 6.2831853) * 43758.5453);
}

vec3 sampleSquare(vec2 suv) {
	return IMG_NORM_PIXEL(feedbackBuffer, squareToBuf(clamp(suv, 0.0, 1.0))).rgb;
}

// Radial RGB split. Strength reaches 1 at 8 degrees of tilt.
vec3 sampleChromatic(vec2 suv) {
	vec2 dir = normalize(suv - 0.5 - vec2(panX, panY) + vec2(0.00001));
	float split = rgbSplit * min(abs(tilt) / 8.0, 1.0);
	float r = sampleSquare(suv + dir * split).r;
	float g = sampleSquare(suv).g;
	float b = sampleSquare(suv - dir * split).b;
	return vec3(r, g, b);
}

void main() {
	if (PASSINDEX == 0) {
		// r = hue phase, g = frames since clear (saturates at 200).
		vec4 s = IMG_NORM_PIXEL(loopState, vec2(0.5));
		if (clearBuffer) {
			gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
		} else {
			float dt = clamp(TIMEDELTA, 0.0, 0.05);
			float hue = fract(s.r + hueSpeed * dt);
			float frames = min(s.g + 1.0, 200.0);
			gl_FragColor = vec4(hue, frames, 0.0, 1.0);
		}
	} else if (PASSINDEX == 1) {
		if (clearBuffer) {
			gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
		} else {
			vec2 suv = bufToSquare(isf_FragNormCoord);
			if (!inside01(suv)) {
				gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
			} else {
				vec4 state = IMG_NORM_PIXEL(loopState, vec2(0.5));
				float hue = state.r;
				float frames = state.g;

				vec3 prev = IMG_NORM_PIXEL(feedbackBuffer, isf_FragNormCoord).rgb;
				vec3 persisted = prev * decay;

				vec2 srcUv = warpUv(suv);
				vec3 incoming = vec3(0.0);
				if (inside01(srcUv)) {
					incoming = applyContrastHue(sampleChromatic(srcUv), hue);
					incoming = mix(incoming, prev, kSmear);
				}

				float prevLuma = dot(prev, vec3(0.333));
				float dim = 1.0 - clamp(prevLuma, 0.0, 1.0);
				float noiseScale = (frames < 200.0) ? 1.0 : 0.25;
				float n = hash(gl_FragCoord.xy) * noiseLevel * noiseScale * (1.0 + dim * 2.5);

				vec3 col = persisted + incoming * gain + n;
				if (inside01(srcUv) && inputGain > 0.0) {
					vec2 inUv = squareToScreen(srcUv, destAspect());
					if (inside01(inUv)) {
						col += IMG_NORM_PIXEL(inputImage, inUv).rgb * inputGain;
					}
				}

				float luma = dot(col, vec3(0.299, 0.587, 0.114));
				col /= 1.0 + max(0.0, luma - kKnee) * kKneeGain;
				col = max(col - kBlackFloor, 0.0);
				gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
			}
		}
	} else {
		float aspect = destAspect();
		vec2 suv = screenToSquare(isf_FragNormCoord, aspect);
		vec3 col = IMG_NORM_PIXEL(feedbackBuffer, squareToBuf(suv)).rgb;
		if (bwOverlay) {
			float l = dot(col, vec3(0.299, 0.587, 0.114));
			col = vec3(l);
			col = (col - 0.5) * 1.42 + 0.5;
			col = max(col - 0.015, 0.0);
		}
		gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
	}
}
