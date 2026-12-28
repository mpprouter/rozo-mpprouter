# Direct provider response policy

Direct settlement relay responses carry a restrictive sandbox CSP and nosniff. JSON, structured JSON media types, plain text, and server-sent events retain their media types. Other or missing media types are returned as attachment downloads. Status, payment challenge/receipt headers, streaming body bytes, and settlement behavior are preserved. Provider headers that modify browser origin state or navigation are removed.

Clients that depend on inline HTML, PDF, image/audio rendering or a non-allowlisted Content-Type must treat the response as downloaded bytes. This policy applies across hosts serving the relay.
