# 9. The sign-in link needs one more press

Status: accepted on 2026-04-27

The link in the sign-in mail opens a page with one button, "Sign in as ...", and only the button uses the link up.

Members sign in with a link that works once. From 20 April, four members at Salt Lane's trial could never get in: "This
link was already used". Their mail provider opens every link to check it for viruses, and that used the link up before
they saw the mail.

We looked at letting a link work several times within ten minutes. A forwarded mail would then be a way in. We looked at
passwords, and did not want to keep them.

The button is a form that sends a POST. The mail scanners we have seen follow links and do not send forms.
