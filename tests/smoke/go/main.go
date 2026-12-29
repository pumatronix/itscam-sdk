// Go wrapper smoke test, against tests/standin/server.js.
//
// Copyright (c) 2026 Pumatronix
//
// Same checks as the other languages (tests/README.md).  Environment:
// ITSCAM_TEST_HOST (127.0.0.1), ITSCAM_TEST_PORT (18080).  Build with cgo
// pointing at the core: CGO_CFLAGS=-I<src/core> CGO_LDFLAGS=-L<build dir>.
package main

/*
#cgo LDFLAGS: -litscam_sdk
#include "c_api/itscam_sdk_c.h"
*/
import "C"

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/pumatronix/itscam-sdk-go/itscam"
)

var failures int

func check(ok bool, name, detail string) {
	status := "PASS"
	if !ok {
		status = "FAIL"
		failures++
	}
	if detail != "" {
		fmt.Printf("%s %s: %s\n", status, name, detail)
	} else {
		fmt.Printf("%s %s\n", status, name)
	}
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func main() {
	host := env("ITSCAM_TEST_HOST", "127.0.0.1")
	port, _ := strconv.Atoi(env("ITSCAM_TEST_PORT", "18080"))
	fmt.Printf("Go smoke against %s:%d\n", host, port)

	check(itscam.GetSDKVersion() != "", "wrapper version", itscam.GetSDKVersion())

	// The wrapper has no call for the native library's version: ask the
	// library itself.  ITSCAM_TEST_EXPECT_VERSION is the library under
	// test, so that a stale copy found first fails instead of passing
	version := C.GoString(C.ITSCAM_getVersion())
	expected := os.Getenv("ITSCAM_TEST_EXPECT_VERSION")
	if expected == "" || version == expected {
		check(version != "", "version", version)
	} else {
		check(false, "version", version+", expected "+expected)
	}

	rest, err := itscam.NewRestClient()
	if err != nil {
		check(false, "rest create", err.Error())
	} else {
		if err := rest.SetBaseUrl(host, uint16(port), "http"); err != nil {
			check(false, "rest base url", err.Error())
		}
		_, err := rest.Login("admin", "1234", 10000)
		check(err == nil, "rest login", errText(err))

		profiles, err := rest.GetProfiles(10000)
		if err != nil {
			check(false, "rest typed get", err.Error())
		} else {
			ok := len(profiles) == 1 && profiles[0].ID == 3 && profiles[0].Name != nil &&
				*profiles[0].Name == "Câmera São João"
			detail := "no profile"
			if len(profiles) > 0 {
				name := "<unset>"
				if profiles[0].Name != nil {
					name = *profiles[0].Name
				}
				detail = fmt.Sprintf("id %d, name %q", profiles[0].ID, name)
			}
			check(ok, "rest typed get", detail)
		}

		_, err = rest.Get("/api/does-not-exist", 10000)
		check(err != nil && strings.Contains(err.Error(), "invalid parameter"),
			"rest 404 maps to invalid parameter", errText(err))
		rest.Close()
	}

	cgi, err := itscam.NewCgiClient()
	if err != nil {
		check(false, "cgi create", err.Error())
	} else {
		if err := cgi.SetBaseUrl(host, uint16(port), "http"); err != nil {
			check(false, "cgi base url", err.Error())
		}
		images, err := cgi.GetSnapshot(nil, 15000)
		if err != nil || len(images) != 1 {
			check(false, "cgi snapshot + jpeg plate", fmt.Sprintf("%d images, %s", len(images), errText(err)))
		} else {
			plates := itscam.ExtractPlateRecognitions(
				itscam.ParseJpegCommentTags(itscam.ExtractJpegComment(images[0].Data)))
			detail := "no plate"
			if len(plates) > 0 {
				detail = plates[0].Plate
			}
			check(len(plates) == 1 && plates[0].Plate == "ABC1D23", "cgi snapshot + jpeg plate", detail)
		}
		cgi.Close()
	}

	if rest, err := itscam.NewRestClient(); err == nil {
		rest.SetBaseUrl(host, uint16(port), "http")
		rest.Login("admin", "1234", 10000)
		telemetry, err := rest.GetSystemTelemetry(10000)
		if err != nil {
			check(false, "telemetry read", err.Error())
		} else {
			h := telemetry.Health
			ok := h != nil && h.Status != nil && *h.Status == "warning" &&
				len(h.Issues) == 1 && h.Issues[0].ID == "storageFull"
			status := "no health"
			if h != nil && h.Status != nil {
				status = "health " + *h.Status
			}
			check(ok, "telemetry read", status)
		}

		// The stand-in pushes every 200 ms
		var received int32
		err = rest.StartTelemetryStream(func(itscam.TelemetryUpdate) { atomic.AddInt32(&received, 1) }, 0)
		for i := 0; i < 100 && atomic.LoadInt32(&received) < 2; i++ {
			time.Sleep(50 * time.Millisecond)
		}
		rest.StopTelemetryStream()
		latest, ok, lerr := rest.LatestTelemetry()
		check(err == nil && atomic.LoadInt32(&received) >= 2 && lerr == nil && ok && latest.Sequence >= 2,
			"telemetry stream", fmt.Sprintf("%d documents %s", atomic.LoadInt32(&received), errText(err)))
		rest.Close()
	} else {
		check(false, "telemetry", err.Error())
	}

	// The stand-in's certificate is self-signed: nobody trusts it
	tlsPort, _ := strconv.Atoi(env("ITSCAM_TEST_TLS_PORT", "18443"))
	if rest, err := itscam.NewRestClient(); err == nil {
		rest.SetBaseUrl(host, uint16(tlsPort), "https")
		_, err := rest.Login("admin", "1234", 10000)
		check(err != nil, "https refuses an untrusted certificate", errText(err))
		rest.Close()
	}
	if rest, err := itscam.NewRestClient(); err == nil {
		rest.SetBaseUrl(host, uint16(tlsPort), "https")
		rest.SetCaCertFile(env("ITSCAM_TEST_CA", "tests/standin/tls/cert.pem"))
		_, err := rest.Login("admin", "1234", 10000)
		profiles, perr := rest.GetProfiles(10000)
		check(err == nil && perr == nil && len(profiles) == 1,
			"https with the certificate trusted", errText(err)+errText(perr))
		rest.Close()
	}

	// Nothing listens on port 1: fails fast and leaves no thread behind
	client, err := itscam.NewClient()
	if err != nil {
		check(false, "binary create", err.Error())
	} else {
		err := client.Connect(host, 1, 2*time.Second)
		check(err != nil, "binary connect to a closed port fails", errText(err))
		client.Close()
	}

	// The stand-in answers each subscription with one snapshot: 1, or 2
	// (another client's) when the subscription asks for all of them
	if client, err := itscam.NewClient(); err == nil {
		binaryPort, _ := strconv.Atoi(env("ITSCAM_TEST_BINARY_PORT", "18060"))
		var received uint64
		client.SetSnapshotCallback(func(r *itscam.CaptureResult) { atomic.StoreUint64(&received, r.FrameInfo.RequestID) })
		err := client.Connect(host, uint16(binaryPort), 10*time.Second)
		check(err == nil, "binary connect", errText(err))
		for expected := uint64(1); err == nil && expected <= 2; expected++ {
			name := "snapshot subscription"
			if expected == 2 {
				name = "other clients' snapshots"
				err = client.SetReceiveAllSnapshots(true)
			}
			if err == nil {
				err = client.SubscribeCaptures(itscam.DefaultCaptureSubscriptionConfig(), 10*time.Second)
			}
			for i := 0; i < 100 && atomic.LoadUint64(&received) != expected; i++ {
				time.Sleep(50 * time.Millisecond)
			}
			check(err == nil && atomic.LoadUint64(&received) == expected, name, errText(err))
		}
		client.Close()
	}

	if failures > 0 {
		fmt.Println("Go smoke: FAILED")
		os.Exit(1)
	}
	fmt.Println("Go smoke: OK")
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
