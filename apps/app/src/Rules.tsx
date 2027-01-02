import { forgetRule, type Rule, type RuleId, rules } from "@vera/client";
import { announce, Button, Notice, plural, Skeleton, useFormats, useWaiting, useWords, words } from "@vera/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { named } from "./folders";
import look from "./Permissions.module.css";

const all = words({
	it: {
		title: "Senza chiedere",
		none: "Nessuna regola. Dopo tre sì uguali Vera te ne propone una.",
		reading: "Leggo le regole…",
		retry: "Riprova",
		unread: "Le regole si leggono quando c'è la connessione.",
		change: "Qualsiasi modifica a",
		where: (agent: string, folder: string, computer: string) => `${agent} in ${folder} su ${computer}`,
		until: (date: string) => `fino al ${date}`,
		never: "mai usata",
		used: plural({ one: "usata {n} volta", other: "usata {n} volte" }),
		takeShort: "Togli",
		take: (act: string) => `Togli la regola: ${act}`,
		taken: "Regola tolta.",
		notTaken: "Non tolta: serve la connessione.",
	},
	en: {
		title: "Without asking",
		none: "No rules yet. After the same yes three times, Vera suggests one.",
		reading: "Reading the rules…",
		retry: "Retry",
		unread: "The rules are read when there is a connection.",
		change: "Any change to",
		where: (agent: string, folder: string, computer: string) => `${agent} in ${folder} on ${computer}`,
		until: (date: string) => `until ${date}`,
		never: "never used",
		used: plural({ one: "used {n} time", other: "used {n} times" }),
		takeShort: "Take back",
		take: (act: string) => `Take back the rule: ${act}`,
		taken: "Rule taken back.",
		notTaken: "Not removed: a connection is needed.",
	},
});

/** The rules of the person: what each covers, how many times it served and one press to take it back. */
export function Rules() {
	const say = useWords(all);
	const format = useFormats();
	const [list, setList] = useState<readonly Rule[]>();
	const [unread, setUnread] = useState(false);
	const [busy, setBusy] = useState<RuleId>();
	const [failed, setFailed] = useState(false);
	const heading = useRef<HTMLHeadingElement>(null);
	const load = useCallback(() => {
		setUnread(false);
		rules().then(setList, () => setUnread(true));
	}, []);
	useEffect(load, [load]);
	const reading = useWaiting(!list && !unread);

	const take = (rule: Rule) => {
		setBusy(rule.id);
		setFailed(false);
		forgetRule(rule.id).then(
			() => {
				setList((was) => was?.filter((one) => one.id !== rule.id));
				setBusy(undefined);
				announce(say.taken);
				// The row it was on is gone: reading goes on from the title.
				heading.current?.focus();
			},
			() => {
				setBusy(undefined);
				setFailed(true);
			},
		);
	};

	return (
		<section className={look.rules} aria-labelledby="rules" data-setting="rules">
			<h3 id="rules" ref={heading} tabIndex={-1}>
				{say.title}
			</h3>
			{reading ? (
				<Skeleton of="lines" label={say.reading} long={{ action: { label: say.retry, onAct: load } }} />
			) : unread ? (
				<Notice tone="warning" action={{ label: say.retry, icon: "renew", onAct: load }}>
					{say.unread}
				</Notice>
			) : list?.length === 0 ? (
				<p className={look.quiet}>{say.none}</p>
			) : (
				<ul>
					{list?.map((rule) => {
						const act = rule.act.act === "command" ? rule.act.line : rule.act.file;
						// Two folders of one name are told apart by the one each is in: a phone has no full path to hover.
						const name = named(rule.folder);
						const twice = list?.some((other) => other.folder !== rule.folder && named(other.folder) === name);
						const folder = twice ? rule.folder.split(/[\\/]/).filter(Boolean).slice(-2).join("/") : name;
						return (
							<li key={rule.id}>
								<div>
									{rule.act.act === "change" && <p className={look.quiet}>{say.change}</p>}
									<code>{act}</code>
									<p className={look.quiet} title={rule.folder}>
										{[
											say.where(rule.agent, folder, rule.computer),
											say.until(format.day(rule.until)),
											rule.used === 0 ? say.never : say.used(rule.used),
										].join(" · ")}
									</p>
								</div>
								<Button kind="quiet" aria-label={say.take(act)} busy={busy === rule.id} onClick={() => take(rule)}>
									{say.takeShort}
								</Button>
							</li>
						);
					})}
				</ul>
			)}
			<p role="status">{failed ? say.notTaken : ""}</p>
		</section>
	);
}
