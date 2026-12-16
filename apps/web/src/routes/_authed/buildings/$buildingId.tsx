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
  photoStatusQuery,
  waitForPhoto,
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
  // long polling: while the worker strips the photo, one request waits at the server for
  // its news; the answer goes into the status query. Leaving the page aborts the request
  useEffect(() => {
    if (photoStatus !== "processing") {
      return;
    }
    const leave = new AbortController();
    waitForPhoto(buildingId, leave.signal).then(
      (status) =>
        queryClient.setQueryData(photoStatusQuery(buildingId).queryKey, status),
      () => undefined // left the page (aborted): nothing to do
    );
    return () => leave.abort();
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
