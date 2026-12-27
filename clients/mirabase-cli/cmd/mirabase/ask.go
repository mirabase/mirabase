package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/termsafe"
)

// exitNoAnswer is ask's exit code when the server answered that the sources do not answer the question.
const exitNoAnswer = 3

type askOpts struct {
	question string
	spaces   []string
	json     bool
	// live prints the answer while it is being written. Only a terminal gets it: text that was already printed may turn
	// out not to be the answer, and a file or a pipe must hold nothing else.
	live bool
}

const askUsage = "Usage: mirabase ask <question> [--space s[,s2]] [--json]"

func parseAsk(args []string) (askOpts, error) {
	fs := flag.NewFlagSet("ask", flag.ExitOnError)
	o := askOpts{}
	space := fs.String("space", envDefault("MIRABASE_SPACE"), spacesHelp)
	fs.BoolVar(&o.json, "json", false, "print the server's answer as one JSON object")
	setUsage(fs, askUsage+`

Answer a question from what is in a Space. [c1], [c2] and so on in the answer name the sources listed below it, each
with the version it was read from. A terminal shows the answer while it is being written. The server needs a model that
answers, and the key needs knowledge:read and knowledge:answer.
Exit codes: 0 answered; 3 the sources do not answer the question; 1 any other failure; 2 a wrong command line. Examples:
  mirabase ask "When do we launch?" --space default
  mirabase ask "Who approves refunds?" --space ext:support,ext:finance --json`)
	pos := parseFlags(fs, args)
	var err error
	if o.question, err = oneText(pos, "question", api.AnswerChars); err != nil {
		return o, usageError{fmt.Errorf("%s\n%w", askUsage, err)}
	}
	if o.spaces, err = readSpaces(fs, *space); err != nil {
		return o, err
	}
	o.live = !o.json && isTerminal(os.Stdout)
	return o, nil
}

func cmdAsk(ctx context.Context, args []string) (int, error) {
	o, err := parseAsk(args)
	if err != nil {
		return 2, err
	}
	c, err := api.FromEnv()
	if err != nil {
		return 1, err
	}
	return withOutput(os.Stdout, func(w io.Writer) (int, error) { return runAsk(ctx, c, w, os.Stderr, o) })
}

func runAsk(ctx context.Context, c *api.Client, w, errw io.Writer, o askOpts) (int, error) {
	shown, replaced := false, false
	on := api.AnswerEvents{}
	if o.live {
		on.Delta = func(text string) {
			shown = true
			io.WriteString(w, termsafe.Text(text))
		}
		on.Replace = func() { replaced = true }
	}
	answer, raw, err := c.Ask(ctx, api.AnswerRequest{Question: o.question, SpaceIDs: o.spaces}, on)
	if err != nil {
		if shown {
			fmt.Fprintln(w)
		}
		if api.CodeOf(err) == api.AnswerNotAvailable {
			// The server's own message says the same for a program that has a model of its own.
			return 1, fmt.Errorf("this server has no model to answer with. Its operator connects one with ./scripts/setup-models.sh (starter) or ./scripts/self-host.sh models. mirabase search works without a model (503 %s)", api.AnswerNotAvailable)
		}
		return 1, requestError(err, o.spaces)
	}
	answered := answer.Status == "answered"
	code := 0
	switch {
	case answered:
	case answer.Reason == "deadline_exceeded":
		// This says nothing about the sources: the same question may well be answered next time.
		code = 1
	default:
		code = exitNoAnswer
	}
	if o.json {
		return code, printDoc(w, raw)
	}
	switch {
	case replaced && shown && answered:
		fmt.Fprint(w, "\n\nThe text above was withdrawn. The answer is:\n\n")
		shown = false
	case shown && !answered:
		fmt.Fprint(w, "\n\nThe text above was withdrawn.\n")
	}
	if !answered {
		fmt.Fprintln(errw, "no answer: "+noAnswer(answer.Reason))
		printNotes(errw, answer.Partial, answer.PendingProcessing.Entries)
		return code, nil
	}
	if !shown {
		io.WriteString(w, strings.TrimSpace(termsafe.Text(answer.Answer)))
	}
	fmt.Fprintln(w)
	if len(answer.Citations) > 0 {
		fmt.Fprintln(w, "\nSources:")
	}
	for _, s := range answer.Citations {
		fmt.Fprintf(w, "[%s] %s\n", cell(s.CitationID), sourceLine(source{s.Path, s.URL, s.Title, s.Source, s.Text, s.VersionID, s.ModifiedAt, s.SpaceName}))
		if text := excerpt(s.Text, o.question); text != "" {
			fmt.Fprintln(w, indent(text))
		}
	}
	printNotes(errw, answer.Partial, answer.PendingProcessing.Entries)
	return code, nil
}

// noAnswer is why there is no answer, from the reason the server gives.
func noAnswer(reason string) string {
	switch reason {
	case "no_evidence":
		return "nothing here is about this question"
	case "model_abstained":
		return "the sources found do not answer this question"
	case "insufficient_evidence":
		return "the model could not name a source for its answer"
	case "deadline_exceeded":
		return "the model did not finish in time; try again"
	}
	return "the server gave none (" + cell(reason) + ")"
}
