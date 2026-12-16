// apps/web/src/routes/_authed/buildings/$buildingId.tsx — the page at /buildings/<an id>: its photo, and an admin's upload
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { API, apiError } from "../../../api";
import {
  buildingQuery,
  type PhotoStatus,
  photoStatusQuery,
} from "../../../queries";

// what the page says when there is no photo to show; only "processing" asks again
const NO_PHOTO = {
  failed: "The photo could not be processed. Upload another.",
  none: "No photo yet.",
  processing: "Processing…",
};

export const Route = createFileRoute("/_authed/buildings/$buildingId")({
  component: BuildingPage,
  loader: ({ context, params }) =>
    context.queryClient.query({
      ...buildingQuery(params.buildingId),
      staleTime: "static",
    }),
  notFoundComponent: () => (
    <p className="text-muted-foreground">
      No such building.{" "}
      <Link className="underline" to="/buildings">
        All buildings
      </Link>
    </p>
  ),
});

function BuildingPage() {
  const { buildingId } = Route.useParams();
  const { data: building } = useSuspenseQuery(buildingQuery(buildingId));
  const {
    data: { photoStatus },
    dataUpdatedAt,
  } = useSuspenseQuery(photoStatusQuery(buildingId));
  const queryClient = useQueryClient();
  // SSE: while the worker strips the photo, one response stays open and the server writes
  // the status into it, now and when the worker is done. Leaving the page closes it
  useEffect(() => {
    if (photoStatus !== "processing") {
      return;
    }
    // withCredentials: the session cookie goes to the API on its other port, as fetch's
    // credentials: "include" (the API's CORS allows this page's origin, with credentials)
    const events = new EventSource(
      `${API}/api/buildings/${buildingId}/photo/events`,
      { withCredentials: true }
    );
    events.onmessage = (event) => {
      queryClient.setQueryData(
        photoStatusQuery(buildingId).queryKey,
        JSON.parse(event.data) as { photoStatus: PhotoStatus }
      );
    };
    // a 401 (signed out) or a 404 (the building deleted) ends an EventSource for good: ask
    // for the building again, and the app's error handling takes over
    events.onerror = () => {
      if (events.readyState === EventSource.CLOSED) {
        queryClient.invalidateQueries({ queryKey: ["buildings", buildingId] });
      }
    };
    // the photo's status changed (or we left): this effect ends, and the stream with it;
    // an EventSource left open would reconnect after the server ends the response
    return () => events.close();
  }, [buildingId, photoStatus, queryClient]);
  const { me } = Route.useRouteContext();
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>
            <h1 className="font-semibold text-2xl">{building.label}</h1>
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4">
          <p className="text-muted-foreground">
            {building.comment ?? "No comment"}
          </p>
          {photoStatus === "ready" ? (
            // the API's own route, with the session cookie (same site); ?v= skips the
            // browser's cached copy after a new upload
            <img
              alt={`The building at ${building.label}`}
              className="max-h-96 w-full rounded-md object-contain"
              height={384}
              src={`${API}/api/buildings/${building.id}/photo?v=${dataUpdatedAt}`}
              width={512}
            />
          ) : (
            <p>{NO_PHOTO[photoStatus]}</p>
          )}
        </CardContent>
      </Card>
      {me.role === "admin" ? <PhotoForm buildingId={building.id} /> : null}
      <Link className={buttonVariants({ variant: "outline" })} to="/buildings">
        All buildings
      </Link>
    </>
  );
}

// multipart/form-data, the way a browser sends a file: FormData, and no Content-Type of
// our own (fetch writes it, with the boundary between the parts)
function PhotoForm({ buildingId }: { buildingId: string }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: async (form: FormData) => {
      const res = await fetch(`${API}/api/buildings/${buildingId}/photo`, {
        body: form,
        credentials: "include",
        method: "POST",
      });
      if (!res.ok) {
        throw await apiError(res, "Upload");
      }
    },
    onError: (e) => setError(e.message),
    onSuccess: () => {
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["buildings", buildingId] });
    },
  });
  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    upload.mutate(new FormData(e.currentTarget));
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2 className="font-semibold text-xl">Upload a photo</h2>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form className="grid max-w-md gap-4" onSubmit={handleSubmit}>
          <Field data-invalid={error !== null}>
            <FieldLabel htmlFor="photo">
              A JPEG, PNG or WebP, 5 MiB at most
            </FieldLabel>
            <Input
              accept="image/jpeg,image/png,image/webp"
              id="photo"
              name="photo"
              required
              type="file"
            />
            <FieldError errors={error ? [{ message: error }] : undefined} />
          </Field>
          <Button disabled={upload.isPending} type="submit">
            {upload.isPending ? "Uploading…" : "Upload"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
