(() => {
	const escapeHTML = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#39;",
	}[char]));

	const lineColor = (departure) => {
		if (departure.Produkt === "UBahn") {
			if (departure.Linienname === "U1") return "#005CA9";
			if (departure.Linienname === "U2") return "#E3000B";
			return "#008A4B";
		}
		if (departure.Produkt === "Tram") return "#7C3AED";
		if (departure.Produkt === "Bus") return "#E3000B";
		return "#111827";
	};

	const formatPlatform = (value, fallback = "-") => {
		const platform = String(value ?? "").trim();
		if (!platform) return fallback;
		if (platform.includes(":")) return platform.split(":").pop() || fallback;
		return platform;
	};

	const badge = (label, title, tone = "slate") => {
		const tones = {
			blue: "border-blue-200 bg-blue-50 text-vag-blue",
			green: "border-green-200 bg-green-50 text-vag-green",
			red: "border-red-200 bg-red-50 text-vag-red",
			slate: "border-slate-200 bg-slate-100 text-slate-700",
		};
		return `<span class="inline-flex h-6 min-w-6 items-center justify-center rounded-md border px-1.5 text-xs font-semibold ${tones[tone] || tones.slate}" title="${escapeHTML(title || label)}">${label}</span>`;
	};
	
	const featureEmojis = {
		Klimatisierung: "❄️",
		Rollstuhlplaetze: "♿",
		Gas: "⛽",
		Diesel: "⛽️",
		CNG: "🍃",
		Elektro: "🔋",
	};
	
	const featureBadges = (departure) => {
		const features = departure.FeatureData || {};
		const badges = [];
	
		if (features.airConditioning) badges.push(badge(featureEmojis.Klimatisierung, `Klimatisierung: ${features.airConditioning}`, features.airConditioning === "ohne" ? "slate" : "blue"));
		if (features.fuelType && featureEmojis[features.fuelType]) badges.push(badge(featureEmojis[features.fuelType], `Kraftstoffart: ${features.fuelType}`, features.fuelType === "Elektro" || features.fuelType === "CNG" ? "green" : "slate"));
		if (features.wheelchairSpaces !== null && features.wheelchairSpaces !== undefined) badges.push(badge(featureEmojis.Rollstuhlplaetze, `${features.wheelchairSpaces} Rollstuhlplätze`, Number(features.wheelchairSpaces) > 0 ? "green" : "red"));
		if (features.accessibleDoors) badges.push(badge("↕", `${features.accessibleDoors} Türen mit Aufstellfläche`, "green"));
		if (features.vehicleInfo === "Langzug" || features.vehicleInfo === "Kurzzug") badges.push(badge(escapeHTML(features.vehicleInfo), "Zuglänge", "slate"));
		if (!badges.length && features.vehicleInfo) badges.push(badge("i", features.vehicleInfo));
	
		return badges.join("");
	};

	const productIcons = {
		Bus: ["🚌", "Bus"],
		UBahn: ["🚇", "U-Bahn"],
		Tram: ["🚋", "Tram"],
		SBahn: ["🚆", "S-Bahn"],
		RBahn: ["🚆", "Regionalbahn"],
	};

	const lineBadge = (departure, showIcon = false) => {
		const product = Object.hasOwn(productIcons, departure.Produkt) ? productIcons[departure.Produkt] : null;
		const icon = showIcon && product ? `<span aria-hidden="true">${product[0]}</span><span class="sr-only">${product[1]}</span>` : "";
		const name = escapeHTML(departure.Linienname || "-");
		return `<span class="inline-flex min-w-10 max-w-full items-center justify-center gap-1 rounded-md px-1.5 py-1 text-xs font-bold text-white sm:text-sm" style="background:${lineColor(departure)}">${icon}<span class="truncate" title="${name}">${name}</span></span>`;
	};

	window.departurePresentation = { escapeHTML, lineBadge, formatPlatform, featureBadges };
})();
