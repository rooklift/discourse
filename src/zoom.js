"use strict";

// zoom_image: a closer look at part of an image already in the room. The area is cut from where
// the image came from, not from the downscaled copy the models were shown: the original file for
// an image the host shared or one from the library, and the SVG itself, drawn again larger, for a
// drawing. So a zoom shows detail the first view couldn't.
//
// An origin says where an image came from:
//   {kind: "file", path}      An image file on the host's disk.
//   {kind: "svg", text}       The SVG as it was when it was rendered.
// with an optional region {left, top, right, bottom}, in fractions of the whole, when the image
// is itself a zoom: zooming into a zoom goes back to the same original.

const sharp = require("sharp");
const {first_line, RENDER_SECONDS, MAX_PNG_BYTES} = require("./render");

const ZOOM_LONG_EDGE = 1024;				// A zoom's longer side is at most this, like a drawing's.
const ZOOM_SHORT_OF = 512;					// An area with fewer pixels than this is enlarged up to it,
const MAX_ENLARGE = 8;						// but never by more than this.
const MAX_SVG_PIXELS = 24000000;			// The most an SVG is drawn at, whole, to cut an area from it.
const MIN_SIDE = 0.01;						// The smallest area: a hundredth of the image each way.
const WHOLE = {left: 0, top: 0, right: 1, bottom: 1};

function make_zoom_tool(max_zooms) {
	let edge = (which) => ({type: "number", description: which});
	return {
		name: "zoom_image",
		description: `Take a closer look at part of an image in the room: any numbered image, whether the host shared it, someone drew it, it came from the library, or it's an earlier zoom. You give the area as fractions of the image you're looking at, from 0 to 1: left and right across its width, top and bottom down its height, so the top-left quarter is left 0, top 0, right 0.5, bottom 0.5. The area is cut from the original file, not from the smaller copy you were shown (a drawing is redrawn from its SVG), so it can show detail that copy doesn't have. The result is posted after your message as a new numbered image, and everyone sees it then, you included; you won't see it during this turn. Images are resent to everyone on every turn, so the room allows ${max_zooms} zooms a session between you; room_status says how many are left.`,
		input_schema: {
			type: "object",
			properties: {
				image: {type: "integer", description: "The image's number, e.g. 3 for Image 3."},
				left: edge("The area's left edge, as a fraction of the image's width: 0 is the left side, 1 the right."),
				top: edge("The area's top edge, as a fraction of the image's height: 0 is the top, 1 the bottom."),
				right: edge("The area's right edge, likewise; more than left."),
				bottom: edge("The area's bottom edge, likewise; more than top."),
			},
			required: ["image", "left", "top", "right", "bottom"],
		},
	};								// Not strict: see NOT_STRICT in utility_tools.js. run_zoom checks every field.
}

// The area a model asked for, checked. Throws with a message meant for the model.

function check_region(input) {
	let region = {};
	for (let key of ["left", "top", "right", "bottom"]) {
		let v = input?.[key];
		if (typeof v !== "number" || !Number.isFinite(v)) {
			throw new Error("left, top, right and bottom must all be numbers, as fractions of the image from 0 to 1.");
		}
		if (v < 0 || v > 1) {
			throw new Error(`${key} is ${v}, but the edges are fractions of the image, from 0 to 1 (0.5 is the middle), not pixels or percentages.`);
		}
		region[key] = v;
	}
	if (region.right - region.left < MIN_SIDE || region.bottom - region.top < MIN_SIDE) {
		throw new Error(region.right <= region.left || region.bottom <= region.top
			? "right must be more than left, and bottom more than top."
			: `the area is too small: at least ${MIN_SIDE} of the image each way.`);
	}
	return region;
}

// An area of an image that is itself an area of something: both as fractions, giving the area
// of the original.

function compose(outer, inner) {
	let w = outer.right - outer.left;
	let h = outer.bottom - outer.top;
	return {
		left: outer.left + inner.left * w,
		top: outer.top + inner.top * h,
		right: outer.left + inner.right * w,
		bottom: outer.top + inner.bottom * h,
	};
}

// "from 25% to 45% of the way across, and 40% to 60% of the way down".

function describe_region(r) {
	let pc = (v) => `${Math.round(v * 1000) / 10}%`;
	return `from ${pc(r.left)} to ${pc(r.right)} of the way across, and ${pc(r.top)} to ${pc(r.bottom)} of the way down`;
}

// The pixels an area covers in an image of this size: {left, top, width, height}, never empty,
// never outside it.

function pixel_box(region, width, height) {
	let left = Math.min(width - 1, Math.max(0, Math.floor(region.left * width)));
	let top = Math.min(height - 1, Math.max(0, Math.floor(region.top * height)));
	let right = Math.min(width, Math.max(left + 1, Math.ceil(region.right * width)));
	let bottom = Math.min(height, Math.max(top + 1, Math.ceil(region.bottom * height)));
	return {left, top, width: right - left, height: bottom - top};
}

// The size to show an area of w x h pixels at: reduced to fit the long edge, or enlarged if it's
// small, within reason.

function shown_size(w, h) {
	let long = Math.max(w, h);
	let scale = long > ZOOM_LONG_EDGE ? ZOOM_LONG_EDGE / long : (long < ZOOM_SHORT_OF ? Math.min(MAX_ENLARGE, ZOOM_SHORT_OF / long) : 1);
	return {width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)), scale};
}

// Cuts the origin's region out, composed with the area asked for. Returns {image, region, detail}:
// image is {media_type, data (base64), width, height, tokens}, region is the area of the original
// (to zoom into this zoom later), and detail is a phrase saying where the pixels came from.
// Throws with a message meant for the model.

async function zoom(origin, asked) {
	let region = compose(origin.region || WHOLE, asked);
	let cut = origin.kind === "svg" ? await zoom_svg(origin.text, region) : await zoom_file(origin.path, region);
	let {buffer, media_type, width, height, detail} = cut;
	return {
		image: {media_type, data: buffer.toString("base64"), width, height, tokens: Math.ceil(width / 28) * Math.ceil(height / 28)},
		region,
		detail,
	};
}

async function zoom_file(full, region) {

	let meta;
	try {
		meta = await sharp(full, {animated: false, limitInputPixels: 268402689}).metadata();
	} catch (error) {
		throw new Error("its original file can no longer be read.");
	}

	// EXIF orientations 5 to 8 swap width and height; the area is of the image as it was shown.

	let [w, h] = (meta.orientation >= 5) ? [meta.height, meta.width] : [meta.width, meta.height];
	let box = pixel_box(region, w, h);
	let size = shown_size(box.width, box.height);

	let buffer;
	let media_type;
	try {

		// rotate() turns it upright (EXIF) before the area is cut, so the area is of what was shown.

		let image = sharp(full, {animated: false, limitInputPixels: 268402689})
			.rotate()
			.extract(box)
			.resize(size.width, size.height, {fit: "fill"})
			.timeout({seconds: RENDER_SECONDS});
		if (meta.hasAlpha) {
			buffer = await image.png({compressionLevel: 9}).toBuffer();
			media_type = "image/png";
		} else {
			buffer = await image.jpeg({quality: 92, mozjpeg: true}).toBuffer();
			media_type = "image/jpeg";
		}
	} catch (error) {
		throw new Error(`the area couldn't be cut from its original file (${first_line(error)}).`);
	}

	let there = `${box.width}x${box.height} pixels there`;
	let detail = size.scale > 1 ? `cut from the original file, which has only ${there}, so it's enlarged`
		: `cut from the original file, which has ${there}`;
	return {buffer, media_type, width: size.width, height: size.height, detail};
}

async function zoom_svg(text, region) {

	let input = Buffer.from(text, "utf8");
	let meta;
	try {
		meta = await sharp(input, {limitInputPixels: false}).metadata();
	} catch (error) {
		throw new Error(`its SVG couldn't be read (${first_line(error)}).`);
	}
	if (!(meta.width > 0 && meta.height > 0)) {
		throw new Error("its SVG has no size.");
	}

	// Drawn whole, large enough that the area's longer side is the long edge (or as large as is
	// reasonable, for a very small area), and the area is cut from that.

	let across = (region.right - region.left) * meta.width;
	let down = (region.bottom - region.top) * meta.height;
	let scale = Math.min(ZOOM_LONG_EDGE / Math.max(across, down), Math.sqrt(MAX_SVG_PIXELS / (meta.width * meta.height)));
	let density = Math.min(100000, Math.max(1, 72 * scale));

	let buffer;
	let media_type = "image/png";
	let size;
	try {
		let drawn = await sharp(input, {density, limitInputPixels: MAX_SVG_PIXELS * 2}).metadata();
		let box = pixel_box(region, drawn.width, drawn.height);
		size = shown_size(box.width, box.height);
		let image = () => sharp(input, {density, limitInputPixels: MAX_SVG_PIXELS * 2})
			.extract(box)
			.resize(size.width, size.height, {fit: "fill"})
			.flatten({background: "#ffffff"})
			.timeout({seconds: RENDER_SECONDS});
		buffer = await image().png({compressionLevel: 9}).toBuffer();
		if (buffer.length > MAX_PNG_BYTES) {
			buffer = await image().jpeg({quality: 92, mozjpeg: true}).toBuffer();
			media_type = "image/jpeg";
		}
	} catch (error) {
		throw new Error(`the area couldn't be drawn from its SVG (${first_line(error)}).`);
	}

	let detail = size.scale > 1 ? "drawn again from the SVG, as large as the room draws one, then enlarged" : "drawn again from the SVG at this size";
	return {buffer, media_type, width: size.width, height: size.height, detail};
}

module.exports = {make_zoom_tool, check_region, compose, describe_region, zoom, ZOOM_LONG_EDGE, MIN_SIDE};
