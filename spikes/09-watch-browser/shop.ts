/** The website somebody looks at from the phone. Invented, with what makes a remote screen fail: accents, a list, a file, a question, something that moves. */
export function shop() {
	const got: any[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		routes: {
			"/": () =>
				new Response(
					`<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Carta Diretta</title><style>body{font:17px system-ui;margin:0;padding:16px;background:#fff}input,select,textarea,button{font:inherit;width:100%;padding:12px;margin:6px 0 16px;box-sizing:border-box}#light{height:120px;background:#c00}p{line-height:1.5}</style>
<h1>Carta Diretta</h1><div id="light"></div><button id="switch">Accendi</button>
<label>Nome <input id="name"></label><label>Note <textarea id="notes" rows="2"></textarea></label><label>Password <input id="secret" type="password"></label>
<label>Consegna <select id="slot"><option>Mattina</option><option>Pomeriggio</option><option>Sera</option></select></label>
<label>Documento <input id="file" type="file"></label><button id="send">Manda</button><p id="said"></p>
${Array.from({ length: 60 }, (_, i) => `<p>Riga ${i + 1}. Il catalogo di primavera ha quarantotto pagine e va in stampa venerdì.</p>`).join("")}
<script>let on=false;document.querySelector("#switch").addEventListener("click",()=>{on=!on;light.style.background=on?"#0a0":"#c00"});
send.onclick=async()=>{if(!confirm("Mando la richiesta?"))return;const f=file.files[0];await fetch("/got",{method:"POST",body:JSON.stringify({name:document.querySelector("#name").value,notes:notes.value,when:slot.value,file:f&&f.name+":"+await f.text()})});said.textContent="Mandata"}</script></html>`,
					{ headers: { "content-type": "text/html" } },
				),
			"/got": { POST: async r => (got.push(await r.json()), new Response("ok")) },
			"/moving": () => new Response(`<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><canvas id="c" width="390" height="700"></canvas><script>const x=c.getContext("2d");let n=0;(function f(){x.fillStyle="hsl("+n%360+" 60% 50%)";x.fillRect(0,0,390,700);x.fillStyle="#fff";for(let i=0;i<40;i++)x.fillRect((n*3+i*37)%390,(i*53+n)%700,30,30);n++;requestAnimationFrame(f)})()</script>`, { headers: { "content-type": "text/html" } }),
		},
	});
	return { got, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
