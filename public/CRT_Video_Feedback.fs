/*{
	"DESCRIPTION": "Analog CRT video feedback. A square monitor is re-photographed by a virtual camera (zoom, tilt, pan), then cover-cropped to the frame. Tilt 0 is square to the screen (axis-aligned loops); non-zero tilt rotates each pass and builds star beams (e.g. 90°→~4, 26°→~7). Phosphor grille seed/split gives color at 0° tilt. Color Mode (pass 3) is display-only: full, RGB selective, and inverted variants with black preserved. Clear reseeds RGB phosphor grain.",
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
			"DEFAULT": 0.991892,
			"LABEL": "Zoom"
		},
		{
			"NAME": "tilt",
			"TYPE": "float",
			"MIN": -180.0,
			"MAX": 180.0,
			"DEFAULT": -26.07,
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
			"LABEL": "RGB Split (camera)"
		},
		{
			"NAME": "phosphorSplit",
			"TYPE": "float",
			"MIN": 0.0,
			"MAX": 0.01,
			"DEFAULT": 0.00095,
			"LABEL": "Phosphor Split"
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
			"NAME": "colorMode",
			"TYPE": "long",
			"VALUES": [
				0,
				1,
				2,
				3,
				4,
				5,
				6,
				7
			],
			"LABELS": [
				"Full",
				"Red",
				"Green",
				"Blue",
				"Inv Full",
				"Inv Red",
				"Inv Green",
				"Inv Blue"
			],
			"DEFAULT": 4,
			"LABEL": "Color Mode"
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
	float L = dot(col, vec3(0.299, 0.587, 0.114));
	if (L < 0.14) {
		return vec3(0.0);
	}
	vec3 lifted = max(col - 0.14, 0.0) / 0.86;
	vec3 inv = vec3(1.0) - lifted;
	float w = smoothstep(0.14, 0.3, L);
	inv *= w;
	if (dot(inv, vec3(0.299, 0.587, 0.114)) < 0.06) {
		return vec3(0.0);
	}
	return inv;
}

vec3 applyBaseViewColorMode(vec3 col, int base) {
	if (base == 0) {
		return col;
	}
	float l = dot(col, vec3(0.299, 0.587, 0.114));
	vec3 gray = bwTone(vec3(l));
	if (base == 1) {
		float r = max(0.0, col.r - max(col.g, col.b));
		return clamp(gray + vec3(r, 0.0, 0.0), 0.0, 1.0);
	}
	if (base == 2) {
		float g = max(0.0, col.g - max(col.r, col.b));
		return clamp(gray + vec3(0.0, g, 0.0), 0.0, 1.0);
	}
	float b = max(0.0, col.b - max(col.r, col.g));
	return clamp(gray + vec3(0.0, 0.0, b), 0.0, 1.0);
}

vec3 applyViewColorMode(vec3 col) {
	int base = colorMode - (colorMode / 4) * 4;
	col = applyBaseViewColorMode(col, base);
	if (colorMode >= 4) {
		col = invertKeepBlack(col);
	}
	return col;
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

vec3 phosphorSeed(vec2 suv) {
	float side = minSide();
	vec2 px = suv * side;
	float triad = floor(px.x);
	vec3 phosphor = mod(triad, 3.0) < 1.0 ? vec3(1.0, 0.0, 0.0) :
		(mod(triad, 3.0) < 2.0 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0));
	vec3 grain = vec3(hash(px), hash(px + 19.17), hash(px + 53.91)) * 0.045;
	return phosphor * 0.018 + grain;
}

vec3 sampleSquare(vec2 suv) {
	return IMG_NORM_PIXEL(feedbackBuffer, squareToBuf(clamp(suv, 0.0, 1.0))).rgb;
}

// Camera RGB split (tilt) + aperture-grille phosphor offset (always on at 0 tilt).
vec3 sampleChromatic(vec2 suv) {
	vec2 dir = normalize(suv - 0.5 - vec2(panX, panY) + vec2(0.00001));
	float camSplit = rgbSplit * min(abs(tilt) / 8.0, 1.0);
	vec2 ph = vec2(phosphorSplit, 0.0);
	float r = sampleSquare(suv + dir * camSplit + ph).r;
	float g = sampleSquare(suv).g;
	float b = sampleSquare(suv - dir * camSplit - ph).b;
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
			vec2 suv = bufToSquare(isf_FragNormCoord);
			gl_FragColor = vec4(phosphorSeed(suv), 1.0);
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
					vec3 smear = IMG_NORM_PIXEL(feedbackBuffer, squareToBuf(clamp(srcUv, 0.0, 1.0))).rgb;
					incoming = mix(incoming, smear, kSmear);
				}

				float prevLuma = dot(prev, vec3(0.333));
				float dim = 1.0 - clamp(prevLuma, 0.0, 1.0);
				float noiseScale = (frames < 200.0) ? 1.0 : 0.25;
				vec2 nPx = gl_FragCoord.xy;
				vec3 n = vec3(hash(nPx), hash(nPx + 19.17), hash(nPx + 53.91)) *
					noiseLevel * noiseScale * (1.0 + dim * 2.5);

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
		col = applyViewColorMode(col);
		gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
	}
}
