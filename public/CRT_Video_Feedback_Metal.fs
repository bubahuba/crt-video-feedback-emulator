/*{
    "CATEGORIES": [
        "Generator",
        "Video Delay"
    ],
    "CREDIT": "CRT video feedback emulator by Peter Huba <hire@huba.sk>",
    "DESCRIPTION": "Analog CRT video feedback for Millumin Metal. The feedback loop runs in a square buffer, then the display pass cover-crops that buffer.",
    "INPUTS": [
        {
            "DEFAULT": 0.991892,
            "LABEL": "Zoom",
            "MAX": 2,
            "MIN": 0.5,
            "NAME": "zoom",
            "TYPE": "float"
        },
        {
            "DEFAULT": -26.07,
            "LABEL": "Tilt",
            "MAX": 180,
            "MIN": -180,
            "NAME": "tilt",
            "TYPE": "float"
        },
        {
            "DEFAULT": 0,
            "LABEL": "Pan X",
            "MAX": 0.5,
            "MIN": -0.5,
            "NAME": "panX",
            "TYPE": "float"
        },
        {
            "DEFAULT": 0,
            "LABEL": "Pan Y",
            "MAX": 0.5,
            "MIN": -0.5,
            "NAME": "panY",
            "TYPE": "float"
        },
        {
            "DEFAULT": 0,
            "LABEL": "Color Mode",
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
            ]
        },
        {
            "LABEL": "Clear",
            "NAME": "clearBuffer",
            "TYPE": "event"
        }
    ],
    "ISFVSN": "2",
    "PASSES": [
        {
            "FLOAT": true,
            "HEIGHT": "1.0",
            "PERSISTENT": true,
            "TARGET": "loopStateA",
            "WIDTH": "1.0"
        },
        {
            "FLOAT": true,
            "HEIGHT": "1.0",
            "PERSISTENT": true,
            "TARGET": "loopStateB",
            "WIDTH": "1.0"
        },
        {
            "FLOAT": true,
            "HEIGHT": "640.0",
            "PERSISTENT": true,
            "TARGET": "feedbackA",
            "WIDTH": "640.0"
        },
        {
            "FLOAT": true,
            "HEIGHT": "640.0",
            "PERSISTENT": true,
            "TARGET": "feedbackB",
            "WIDTH": "640.0"
        },
        {
        }
    ]
}
*/

const float kSmear = 0.08;
const float kBlackFloor = 0.01;
const float kKnee = 0.62;
const float kKneeGain = 5.0;
const float kDecay = 0.9;
const float kContrast = 1.32;
const float kHueSpeed = 0.108;
const float kRgbSplit = 0.004;
const float kPhosphorSplit = 0.00095;
const float kNoise = 0.028;
const float kGain = 0.33;

float destAspect() {
	return RENDERSIZE.x / max(RENDERSIZE.y, 1.0);
}

vec2 screenToSquare(vec2 uv, float aspect) {
	if (aspect > 1.0) {
		uv.y = (uv.y - 0.5) / aspect + 0.5;
	} else if (aspect < 1.0) {
		uv.x = (uv.x - 0.5) * aspect + 0.5;
	}
	return uv;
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
	rgb = (rgb - 0.5) * kContrast + 0.5;
	vec3 hsv = rgb2hsv(clamp(rgb, 0.0, 1.0));
	hsv.x = fract(hsv.x + hueShift);
	return hsv2rgb(hsv);
}

float hash(vec2 p) {
	vec3 p3 = fract(vec3(p.xyx) * 0.1031);
	p3 += dot(p3, p3.yzx + 33.33);
	return fract((p3.x + p3.y) * p3.z);
}

vec2 insetUv(vec2 uv) {
	float e = 0.5 / max(min(RENDERSIZE.x, RENDERSIZE.y), 1.0);
	return clamp(uv, vec2(e), vec2(1.0 - e));
}

vec3 phosphorSeed(vec2 suv) {
	vec2 px = suv * 1920.0;
	float triad = floor(suv.x * 1920.0);
	vec3 phosphor = mod(triad, 3.0) < 1.0 ? vec3(1.0, 0.0, 0.0) :
		(mod(triad, 3.0) < 2.0 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0));
	vec3 grain = vec3(hash(px), hash(px + 19.17), hash(px + 53.91)) * 0.045;
	return phosphor * 0.018 + grain;
}

vec3 sampleSquare(vec2 suv) {
	return IMG_NORM_PIXEL(feedbackB, insetUv(suv)).rgb;
}

vec3 sampleChromatic(vec2 suv) {
	vec2 dir = normalize(suv - 0.5 - vec2(panX, panY) + vec2(0.00001));
	float camSplit = kRgbSplit * min(abs(tilt) / 8.0, 1.0);
	vec2 ph = vec2(kPhosphorSplit, 0.0);
	float r = sampleSquare(suv + dir * camSplit + ph).r;
	float g = sampleSquare(suv).g;
	float b = sampleSquare(suv - dir * camSplit - ph).b;
	return vec3(r, g, b);
}

vec4 feedbackStep(vec2 suv) {
	vec4 state = IMG_NORM_PIXEL(loopStateA, vec2(0.25));
	float hue = state.r;
	float frames = state.g;

	vec3 prev = IMG_NORM_PIXEL(feedbackB, insetUv(suv)).rgb;
	vec3 persisted = prev * kDecay;

	vec2 srcUv = warpUv(suv);
	vec3 incoming = vec3(0.0);
	if (inside01(srcUv)) {
		incoming = applyContrastHue(sampleChromatic(srcUv), hue);
		vec3 smear = IMG_NORM_PIXEL(feedbackB, insetUv(srcUv)).rgb;
		incoming = mix(incoming, smear, kSmear);
	}

	float prevLuma = dot(prev, vec3(0.333));
	float dim = 1.0 - clamp(prevLuma, 0.0, 1.0);
	float noiseScale = (frames < 200.0) ? 1.0 : 0.25;
	vec2 nUv = suv * 1920.0;
	vec3 n = vec3(hash(nUv), hash(nUv + 19.17), hash(nUv + 53.91)) *
		kNoise * noiseScale * (1.0 + dim * 2.5);

	vec3 col = persisted + incoming * kGain + n;
	float luma = dot(col, vec3(0.299, 0.587, 0.114));
	col /= 1.0 + max(0.0, luma - kKnee) * kKneeGain;
	col = max(col - kBlackFloor, 0.0);
	return vec4(clamp(col, 0.0, 1.0), 1.0);
}

void main() {
	if (PASSINDEX == 0) {
		vec4 s = IMG_NORM_PIXEL(loopStateB, vec2(0.25));
		if (clearBuffer > 0) {
			gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
		} else {
			float dt = clamp(TIMEDELTA, 0.0, 0.05);
			float hue = fract(s.r + kHueSpeed * dt);
			float frames = min(s.g + 1.0, 200.0);
			gl_FragColor = vec4(hue, frames, 0.0, 1.0);
		}
	} else if (PASSINDEX == 1) {
		gl_FragColor = IMG_NORM_PIXEL(loopStateA, vec2(0.25));
	} else if (PASSINDEX == 2) {
		vec2 suv = isf_FragNormCoord;
		if (clearBuffer > 0 || FRAMEINDEX < 2) {
			gl_FragColor = vec4(phosphorSeed(suv), 1.0);
		} else {
			gl_FragColor = feedbackStep(suv);
		}
	} else if (PASSINDEX == 3) {
		gl_FragColor = IMG_NORM_PIXEL(feedbackA, isf_FragNormCoord);
	} else if (PASSINDEX == 5) {
		// VVISFKit allocateGpuResources duplicates the pass list.
		// The second copy uses PASSINDEX 5-9 and must not re-run display
		// into the persistent feedback targets.
		gl_FragColor = IMG_NORM_PIXEL(loopStateB, vec2(0.25));
	} else if (PASSINDEX == 6) {
		gl_FragColor = IMG_NORM_PIXEL(loopStateA, vec2(0.25));
	} else if (PASSINDEX == 7) {
		gl_FragColor = IMG_NORM_PIXEL(feedbackB, isf_FragNormCoord);
	} else if (PASSINDEX == 8) {
		gl_FragColor = IMG_NORM_PIXEL(feedbackA, isf_FragNormCoord);
	} else {
		float aspect = destAspect();
		vec2 suv = screenToSquare(isf_FragNormCoord, aspect);
		vec3 col = vec3(0.0);
		if (inside01(suv)) {
			col = IMG_NORM_PIXEL(feedbackA, suv).rgb;
		}
		col = applyViewColorMode(col);
		gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
	}
}
