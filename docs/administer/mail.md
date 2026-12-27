<!-- reference: English only -->

# Email

Vera can send mail through your own SMTP server: invitations, password links and a few notices about an account. It is off until you set a server. Without one, nothing changes: you copy each link and pass it on yourself.

## Set it up

The installation's **owner** does this, in Settings, under **Email**. An administrator who is not the owner sees whether mail is on and nothing else: whoever runs the mail server reads every password link, the owner's included.

1. Choose **SMTP** and fill in the server name, the security (STARTTLS, TLS or none), the port, the sender address and, if the server asks for them, a user name and a password.
2. Press **Send a test**. It goes to your own address, with what is on the page, saved or not. The saved password is used only for the saved server, port, security and user name: for another one, type it again.
3. Save. The password goes to the vault. Saving restarts the head, which takes about three minutes and keeps answering meanwhile.

`none` sends without TLS and is meant for a relay on the same machine or network. A password is never sent without TLS to another machine.

In the tenant file the same thing is a `mail` block, with the password in the credential `MAIL_PASSWORD` when `user` is set ([tenants.md](../self-host/tenants.md#mail)).

Links in a mail are built from the installation's public address (`domain`), never from the address a request came in on.

## What is mailed

| When | Who gets it | Link |
| --- | --- | --- |
| a person or a guest is invited | that address | single use, 7 days (a guest's never outlives the guest) |
| an administrator makes a password link | the person | single use, 24 hours |
| someone presses **Forgot password?** | that address, if it has a password account | single use, 1 hour; a link an administrator made keeps working |
| a person's address is changed | the new address, to confirm it | single use, 24 hours |
| an account signs in from a device it was not seen on | the person | to **Forgot password?** |
| a person's access, or a guest, is ended by someone | the person | none |
| a person has been erased | the address they had, unless it was given back meanwhile | none |

Each mail is in the person's language (English or Italian): the one their page had at their last message, else the installation's. It is plain text with the same text in simple HTML, the installation's name and mark, and no picture fetched from anywhere. Nothing private is in a subject.

Under company sign-in there are no passwords: an invitation says to sign in with the company account, and no password link is offered. A newly added person has no link to copy there, and gets the mail when you add them.

The first sign-in after mail is turned on records the device and tells nobody.

## Limits, and when a mail does not leave

One address gets at most 3 password links an hour and 5 mails an hour of any other kind, and at most 5 new-device notices a day. One person causes at most 20 mails to guests a day, invitations and endings together. The installation sends at most 100 mails an hour and 500 a day, password links aside: using up the installation's mail stops nobody from getting back in. The sign-in page gives the same answer for every address, so it does not say who has an account.

Beside an invitation, in People and roles, you see whether it was mailed, or why not: the address was refused, the server refused the message, the name and password or the sender, the secure connection failed, the server did not answer, or a limit was reached. The link is still shown, so you can pass it on.

Only what the server answers while Vera hands the message over is seen. A bounce that comes back later lands in the sender's mailbox: read it there. What became of a mail is kept for 30 days.

## Your sender domain

Mail from a domain without these records is often taken for spam. Publish them where the domain is managed, then press **Check DNS** on the same page.

| Record | Where | What it says |
| --- | --- | --- |
| SPF | `TXT` at the domain | `v=spf1 include:<your mail service> ~all`: who may send for the domain. One record only |
| DKIM | `TXT` or `CNAME` at `<selector>._domainkey.<domain>` | the key your mail service signs with; the service gives the selector and the record |
| DMARC | `TXT` at `_dmarc.<domain>` | `v=DMARC1; p=none; rua=mailto:<sender>` to start with; `quarantine` or `reject` once the reports look right |

The check reads what DNS answers now. It does not judge whether your SPF record really covers the server you send through.

## Someone is locked out

With mail on and passwords, anyone who forgot theirs presses **Forgot password?** on the sign-in page, the owner too. A second factor, where one is set, is still asked afterwards: the link changes the password and nothing else.

Without mail, or when the second factor is lost as well, the way back is on the machine.

Only the owner can make someone else the owner (the operator's command line still can). While mail is on, only the owner can also change the owner's own address: whoever held it could otherwise ask for a password link there and sign in as the owner.

## Turning it off

Choose **Off** and save. No mail is sent, and links are passed on by hand again. Links already mailed keep working until they expire.

An older version of Vera does not know the `mail` block and refuses a tenant file that has one. Before going back to such a version, turn mail off.
