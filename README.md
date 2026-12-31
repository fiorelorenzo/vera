# Vera

> This is the `legacy` branch, the first Vera: urgent fixes only. The new one is on [`main`](https://github.com/letsrebase/vera).

Vera is a self-hosted AI assistant for a person or a small team. You talk to it in a chat on the web or on your phone, it remembers what matters, it can run scripts on files in a sandbox and drive a browser for you, and every action that changes something outside the chat waits for your approval.

It runs on your own server, from one Docker command, and it keeps its tools, its credentials and its memory behind gates that the model cannot talk its way past.

<!-- Screenshot goes here: save it as docs/images/vera.png and add an image line for it. -->

## Documentation

[docs/](docs/README.md) is laid out by who reads it:

- [Use](docs/use/README.md): talk to Vera.
- [Administer](docs/administer/README.md): people, sign-in and connectors of an installation.
- [Self-host](docs/self-host/README.md): install it on a server of your own.
- [Operate](docs/operate/README.md): back it up, update it, keep it running.
- [Develop](docs/develop/README.md): change the code.

To try it, you need a Linux machine with Docker, a domain that points at it and a model: [installing Vera](docs/self-host/install.md).

## Contributing and security

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Please report a vulnerability privately, as [SECURITY.md](SECURITY.md) says, and follow the [code of conduct](CODE_OF_CONDUCT.md).

## License

Vera is licensed under the GNU Affero General Public License v3.0 only ([LICENSE](LICENSE)). The head in `apps/librechat` is a fork of [LibreChat](https://github.com/danny-avila/LibreChat), which is MIT-licensed; its own [license notice](apps/librechat/LICENSE) is kept with it, and its authors have the credit for the chat interface Vera is built on.
