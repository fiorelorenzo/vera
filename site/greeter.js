"use strict";
// The one who greets looks at a pointer that comes near, and at the button that has the focus.
addEventListener("DOMContentLoaded", () => {
	const greeter = document.querySelector(".greeter");
	if (!greeter || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
	const eyes = greeter.querySelectorAll(".look");
	const balls = greeter.querySelectorAll(".ball");
	let back;
	const look = (element) => {
		const box = greeter.getBoundingClientRect();
		const dx = element.x - (box.left + box.width / 2);
		const dy = element.y - (box.top + box.height / 2);
		const far = Math.hypot(dx, dy) || 1;
		if (far > 420) return;
		const much = Math.min(1, far / (box.width * 1.4 + 40));
		const [x, y] = [(dx / far) * much, (dy / far) * much];
		greeter.toggleAttribute("data-held", true);
		for (const one of eyes) one.style.translate = `${x * 4}px ${y * 3}px`;
		for (const one of balls) one.style.translate = `${x * 3}px ${y * 2.5}px`;
		clearTimeout(back);
		back = setTimeout(() => {
			for (const one of [...eyes, ...balls]) one.style.translate = "";
			greeter.removeAttribute("data-held");
		}, 1600);
	};
	addEventListener("pointermove", (event) => look({ x: event.clientX, y: event.clientY }), { passive: true });
	addEventListener("focusin", (event) => {
		if (!event.target.matches("button, a")) return;
		const box = event.target.getBoundingClientRect();
		look({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
	});
});
