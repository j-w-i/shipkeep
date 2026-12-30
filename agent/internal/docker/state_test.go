package docker

import (
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestManagedContainersIncludesStoppedAndRejectsDaemonFailure(t *testing.T) {
	var fail atomic.Bool
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1.47/containers/json" || r.URL.Query().Get("all") != "true" || r.URL.Query().Get("filters") != `{"label":["sk.managed=true"]}` {
			t.Error("incorrect inventory query")
		}
		if fail.Load() {
			http.Error(w, "private", 500)
			return
		}
		_, _ = w.Write([]byte(`[{"Id":"id","Names":["/sk-a"],"State":"exited","Labels":{"sk.managed":"true"}}]`))
	})
	containers, err := client.ManagedContainers(t.Context())
	if err != nil || len(containers) != 1 || containers[0].State != "exited" {
		t.Fatalf("inventory: %v, %v", containers, err)
	}
	fail.Store(true)
	if containers, err = client.ManagedContainers(t.Context()); err == nil || containers != nil {
		t.Fatal("failed request returned a usable inventory")
	}
}

func TestOnlySizedInventoryRequestsWritableLayerSizes(t *testing.T) {
	type seenRequest struct {
		method string
		path   string
		query  url.Values
	}
	const wantSize int64 = 5368709120

	var (
		mu       sync.Mutex
		requests []seenRequest
		fail     atomic.Bool
	)
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		mu.Lock()
		requests = append(requests, seenRequest{method: r.Method, path: r.URL.Path, query: query})
		mu.Unlock()

		if fail.Load() {
			http.Error(w, "private", http.StatusInternalServerError)
			return
		}
		if slices.Equal(query["size"], []string{"true"}) {
			_, _ = w.Write([]byte(`[{"Id":"sized-exited","Names":["/sk-sized"],"State":"exited","Labels":{"sk.managed":"true"},"SizeRw":5368709120}]`))
			return
		}
		_, _ = w.Write([]byte(`[{"Id":"plain-running","Names":["/sk-plain"],"State":"running","Labels":{"sk.managed":"true"}}]`))
	})

	plain, err := client.ManagedContainers(t.Context())
	if err != nil || len(plain) != 1 || plain[0].ID != "plain-running" || plain[0].SizeRw != 0 {
		t.Fatalf("ordinary inventory: %+v, %v", plain, err)
	}

	sized, err := client.ManagedContainersWithSize(t.Context())
	if err != nil || len(sized) != 1 {
		t.Fatalf("sized inventory: %+v, %v", sized, err)
	}
	if sized[0].ID != "sized-exited" || sized[0].State != "exited" || sized[0].SizeRw != wantSize {
		t.Fatalf("sized container = %+v, want id=sized-exited state=exited size=%d", sized[0], wantSize)
	}

	fail.Store(true)
	if failed, err := client.ManagedContainersWithSize(t.Context()); err == nil || failed != nil {
		t.Fatalf("HTTP 500 sized inventory returned %+v, %v", failed, err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 3 {
		t.Fatalf("recorded %d requests, want 3", len(requests))
	}
	for i, req := range requests {
		if req.method != http.MethodGet || req.path != "/v1.47/containers/json" {
			t.Fatalf("request %d: got %s %s, want GET /v1.47/containers/json", i, req.method, req.path)
		}
		if !slices.Equal(req.query["all"], []string{"true"}) {
			t.Fatalf("request %d: all=%q, want [true]", i, req.query["all"])
		}
		if !slices.Equal(req.query["filters"], []string{`{"label":["sk.managed=true"]}`}) {
			t.Fatalf("request %d: filters=%q", i, req.query["filters"])
		}
	}
	if _, hasSize := requests[0].query["size"]; hasSize {
		t.Fatalf("ordinary inventory unexpectedly sent size=%q", requests[0].query["size"])
	}
	if !slices.Equal(requests[1].query["size"], []string{"true"}) {
		t.Fatalf("sized inventory sent size=%q, want [true]", requests[1].query["size"])
	}
	if !slices.Equal(requests[2].query["size"], []string{"true"}) {
		t.Fatalf("sized error probe sent size=%q, want [true]", requests[2].query["size"])
	}
}

func TestVolumeSizesKeepsManagedVolumesDockerMeasured(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1.47/volumes" && r.URL.Query().Get("filters") == `{"label":["sk.managed=true"]}`:
			_, _ = w.Write([]byte(`{"Volumes":[{"Name":"sk-a","Labels":{"sk.managed":"true"}}]}`))
		case r.URL.Path == "/v1.47/system/df" && r.URL.Query().Get("type") == "volume":
			_, _ = w.Write([]byte(`{"Volumes":[
				{"Name":"sk-a","Labels":{"sk.managed":"true"},"UsageData":{"Size":4096,"RefCount":1}},
				{"Name":"sk-remote","Labels":{"sk.managed":"true"},"UsageData":{"Size":-1,"RefCount":0}},
				{"Name":"sk-unmeasured","Labels":{"sk.managed":"true"}},
				{"Name":"someone-elses","Labels":null,"UsageData":{"Size":1048576,"RefCount":1}}]}`))
		default:
			t.Errorf("unexpected request %s", r.URL)
		}
	})
	volumes, err := client.ManagedVolumes(t.Context())
	if err != nil || len(volumes) != 1 || volumes[0].Name != "sk-a" {
		t.Fatalf("managed volumes: %v, %v", volumes, err)
	}
	sizes, err := client.VolumeSizes(t.Context())
	if err != nil || len(sizes) != 1 || sizes[0] != (VolumeSize{Name: "sk-a", Bytes: 4096}) {
		t.Fatalf("sizes: %v, %v", sizes, err)
	}
}

func TestVolumeSizesBoundsTheAnswer(t *testing.T) {
	client := fakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"Volumes":[{"Name":"` + strings.Repeat("a", maxUsageBody) + `"}]}`))
	})
	if sizes, err := client.VolumeSizes(t.Context()); err == nil || sizes != nil {
		t.Fatal("an answer larger than the bound was used")
	}
}
