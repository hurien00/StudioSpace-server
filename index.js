import express from 'express';
import { MongoClient, ServerApiVersion, ObjectId } from 'mongodb';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import 'dotenv/config';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { toNodeHandler } from "better-auth/node";

const app = express();
const port = process.env.PORT || 8000;


// CLIENT_URL is the deployed frontend URL. It may contain a comma-separated
// list so a production domain and Vercel preview deployments can both connect.
const CLIENT_URLS = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const CLIENT_URL = CLIENT_URLS[0];
const JWT_COOKIE_NAME = "studio_token";

const JWKS = createRemoteJWKSet(new URL(`${CLIENT_URL}/api/auth/jwks`));

app.use(cors({
  origin(origin, callback) {
    // No Origin header (curl, health checks, server-to-server) is allowed.
    if (!origin || CLIENT_URLS.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`Origin ${origin} is not allowed by CORS`));
  },
  credentials: true
}));
app.use(express.json({ limit: "8mb" }));
app.use(cookieParser());

// Vercel's Express runtime calls the exported app directly. Make sure the
// Mongo connection and routes are ready before any request is routed.
app.use(async (_req, _res, next) => {
  try {
    await init();
    return next();
  } catch (error) {
    console.error("Failed to initialize server:", error);
    return _res.status(500).json({ message: "Server initialization failed" });
  }
});

// Vercel's Express runtime forwards requests to "/" (the whole app) and
// reserves the "/api" path prefix for serverless functions, so the client
// talks to `/studios`, `/bookings`, etc. Locally (and via the Vercel
// function catch-all) the same endpoints are also available under `/api`.
// Normalise both forms to the `/api/...` routes declared below.
app.use((req, _res, next) => {
  const path = req.url.split("?")[0];
  if (path !== "/" && path !== "/api" && !path.startsWith("/api/")) {
    req.url = `/api${req.url}`;
  }
  next();
});

const uri = process.env.MONGODB_URI;
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  }
});

async function run() {
  try {
    await client.connect();
    const db = client.db("stdio_space");
    const studiosCollection = db.collection("studios");
    const usersCollection = db.collection("users");
    const bookingsCollection = db.collection("bookings");
    const wishlistsCollection = db.collection("wishlists");

    console.log("Successfully connected to MongoDB!");

    const auth = betterAuth({
      baseURL:
        process.env.BETTER_AUTH_URL ||
        (process.env.VERCEL_URL
          ? `https://${process.env.VERCEL_URL}`
          : `http://localhost:${port}`),
      secret: process.env.BETTER_AUTH_SECRET,
      database: mongodbAdapter(db, { client }),
      emailAndPassword: { enabled: true },
      plugins: [jwt({ jwt: { expirationTime: "7d" } })],
      session: {
        cookieCache: {
          enabled: true,
          strategy: 'jwt',
          maxAge: 7 * 24 * 60 * 60
        }
      }
    });

    app.all("/api/auth/*splat", toNodeHandler(auth));

    const verifyToken = async (req, res, next) => {
      const cookieToken = req.cookies?.[JWT_COOKIE_NAME];
      const authHeader = req.headers.authorization;
      const bearerToken =
        typeof authHeader === "string" && authHeader.startsWith("Bearer ")
          ? authHeader.slice(7).trim()
          : null;

      const token = cookieToken || bearerToken;

      if (!token) {
        return res.status(401).send({
          message: "401 Unauthorized: Please sign in to continue",
        });
      }

      try {
        const { payload } = await jwtVerify(token, JWKS);

        if (!payload.email) {
          return res.status(401).send({
            message: "401 Unauthorized: Token does not contain a user",
          });
        }

        req.user = {
          ...payload,
          id: payload.sub ?? payload.id,
        };

        return next();
      } catch (error) {
        console.error("JWT verification failed:", error.message);
        return res.status(401).send({
          message: "401 Unauthorized: Invalid or expired token",
        });
      }
    };

    app.get('/', (req, res) => {
      res.send({ message: 'StudioSpace Server is running fine' });
    });

    app.get('/api/studios/featured', async (req, res) => {
      try {
        const featuredStudios = await studiosCollection.find({}).sort({ rating: -1 }).limit(6).toArray();
        return res.status(200).send(featuredStudios);
      } catch (error) {
        console.error("Error fetching featured studios:", error);
        return res.status(500).send({ message: "Failed to fetch featured studios" });
      }
    });

    app.get('/api/studios/my-listings', verifyToken, async (req, res) => {
      try {
        const email = req.user.email;
        const query = { $or: [{ userEmail: email }, { ownerEmail: email }] };
        const result = await studiosCollection.find(query).toArray();
        return res.status(200).send(result);
      } catch (error) {
        console.error("Error fetching user listings:", error);
        return res.status(500).send({ message: "Failed to fetch user listings" });
      }
    });

    app.get('/api/studios/:id', async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: "Invalid studio ID format" });
        }
        const studio = await studiosCollection.findOne({ _id: new ObjectId(id) });
        if (!studio) {
          return res.status(404).send({ message: "Studio not found in database" });
        }
        return res.status(200).send(studio);
      } catch (error) {
        console.error("Error fetching studio by ID:", error);
        return res.status(500).send({ message: "Failed to fetch studio details" });
      }
    });

    app.get('/api/studios', async (req, res) => {
      try {
        const result = await studiosCollection.find({}).toArray();
        return res.status(200).send(result);
      } catch (error) {
        console.error("Error fetching all studios:", error);
        return res.status(500).send({ message: "Failed to fetch all studios" });
      }
    });

    app.post('/api/studios', verifyToken, async (req, res) => {
      try {
        const { title, category, hourlyRate, securityDeposit, maxCapacity, location, image, amenities, overview } = req.body;
        if (!title || !category || !hourlyRate || !location || !image) {
          return res.status(400).send({ message: "Required fields are missing" });
        }
        const studioData = {
          title,
          category,
          hourlyRate: Number(hourlyRate),
          securityDeposit: Number(securityDeposit || 0),
          maxCapacity: Number(maxCapacity || 1),
          location,
          image,
          amenities: Array.isArray(amenities) ? amenities : [],
          overview,
          // Store both naming variants so older listings and newer checks agree.
          userName: req.user.name || "Studio Owner",
          userEmail: req.user.email,
          ownerName: req.user.name || "Studio Owner",
          ownerEmail: req.user.email,
          rating: 4.9,
          createdAt: new Date()
        };
        const result = await studiosCollection.insertOne(studioData);
        return res.status(201).send({ message: "Studio added successfully", studioId: result.insertedId });
      } catch (error) {
        console.error("Error adding studio:", error);
        return res.status(500).send({ message: "Failed to add studio" });
      }
    });

    // Studio Route with Ownership Validation
    app.put('/api/studios/:id', verifyToken, async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: "Invalid studio ID format" });
        }

        const existingStudio = await studiosCollection.findOne({ _id: new ObjectId(id) });
        if (!existingStudio) {
          return res.status(404).send({ message: "Studio not found in database" });
        }

        const isOwner =
          existingStudio.userEmail === req.user.email ||
          existingStudio.ownerEmail === req.user.email;

        if (!isOwner) {
          return res.status(403).send({ message: "Forbidden: You are not authorized to edit this studio" });
        }

        const updatedData = req.body;
        const filter = { _id: new ObjectId(id) };
        const updateDoc = {
          $set: {
            title: updatedData.title,
            category: updatedData.category,
            hourlyRate: Number(updatedData.hourlyRate),
            securityDeposit: Number(updatedData.securityDeposit || 0),
            maxCapacity: Number(updatedData.maxCapacity || 1),
            location: updatedData.location,
            image: updatedData.image,
            amenities: Array.isArray(updatedData.amenities)
              ? updatedData.amenities
              : existingStudio.amenities || [],
            overview: updatedData.overview,
            updatedAt: new Date(),
          },
        };
        const result = await studiosCollection.updateOne(filter, updateDoc);
        return res.status(200).send({ message: "Studio updated successfully", result });
      } catch (error) {
        console.error("Error updating studio:", error);
        return res.status(500).send({ message: "Failed to update studio" });
      }
    });

    // Delete Studio Route with Ownership Validation
    app.delete('/api/studios/:id', verifyToken, async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: "Invalid studio ID format" });
        }

        const existingStudio = await studiosCollection.findOne({ _id: new ObjectId(id) });
        if (!existingStudio) {
          return res.status(404).send({ message: "Studio not found in database" });
        }

        const isOwner =
          existingStudio.userEmail === req.user.email ||
          existingStudio.ownerEmail === req.user.email;

        if (!isOwner) {
          return res.status(403).send({ message: "Forbidden: You are not authorized to delete this studio" });
        }

        const query = { _id: new ObjectId(id) };
        const result = await studiosCollection.deleteOne(query);

        return res.status(200).send({ message: "Studio deleted successfully", result });
      } catch (error) {
        console.error("Error deleting studio:", error);
        return res.status(500).send({ message: "Failed to delete studio" });
      }
    });

    app.post('/api/bookings', verifyToken, async (req, res) => {
      try {
        const bookingData = req.body;
        const { studioId, date, startTime, hours } = bookingData;

        if (!studioId || !date || !startTime || !hours) {
          return res.status(400).send({ message: "Required booking fields (studioId, date, startTime, hours) are missing" });
        }

        if (!ObjectId.isValid(studioId)) {
          return res.status(400).send({ message: "Invalid studio ID format" });
        }

        const numberOfHours = Number(hours);
        if (!Number.isFinite(numberOfHours) || numberOfHours < 1 || numberOfHours > 24) {
          return res.status(400).send({ message: "Booking duration must be between 1 and 24 hours" });
        }

        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
          return res.status(400).send({ message: "Please provide a valid booking date (YYYY-MM-DD)" });
        }

        if (!/^\d{2}:\d{2}$/.test(String(startTime))) {
          return res.status(400).send({ message: "Please provide a valid start time (HH:MM)" });
        }

        const studio = await studiosCollection.findOne({ _id: new ObjectId(studioId) });
        if (!studio) {
          return res.status(404).send({ message: "Studio not found in database" });
        }

        const [startHour, startMinute] = String(startTime).split(":").map(Number);
        const newBookingStartMinutes = startHour * 60 + startMinute;
        const newBookingEndMinutes = newBookingStartMinutes + numberOfHours * 60;

        const existingBookings = await bookingsCollection.find({
          $or: [
            { studioId: studioId },
            { studioId: new ObjectId(studioId) },
          ],
          date: date,
          status: { $in: ["Pending", "Confirmed"] }
        }).toArray();

        for (const existing of existingBookings) {
          if (existing.startTime && existing.hours) {
            const [exStartH, exStartM] = String(existing.startTime).split(":").map(Number);
            const existingStartMinutes = exStartH * 60 + exStartM;
            const existingEndMinutes = existingStartMinutes + Number(existing.hours) * 60;

            const isOverlapping = 
              newBookingStartMinutes < existingEndMinutes && 
              newBookingEndMinutes > existingStartMinutes;

            if (isOverlapping) {
              return res.status(409).send({ 
                message: `Time slot collision! This studio is already booked from ${existing.startTime} for ${existing.hours} hours on this date.` 
              });
            }
          }
        }

        const hourlyRate = Number(studio.hourlyRate ?? studio.price ?? 0);

        const newBooking = {
          studioId,
          studioTitle: studio.title,
          studioImage: studio.image,
          location: studio.location,
          date,
          startTime,
          hours: numberOfHours,
          timeSlot: `${startTime} (${numberOfHours} Hours)`,
          hourlyRate,
          totalPrice: hourlyRate * numberOfHours,
          userEmail: req.user.email,
          userName: req.user.name || "User",
          status: "Pending",
          createdAt: new Date()
        };

        const result = await bookingsCollection.insertOne(newBooking);
        return res.status(201).send({ message: "Booking created successfully", bookingId: result.insertedId });
      } catch (error) {
        console.error("Error creating booking:", error);
        return res.status(500).send({ message: "Failed to create booking" });
      }
    });

    app.get('/api/bookings', verifyToken, async (req, res) => {
      try {
        const email = req.user.email;
        const result = await bookingsCollection.find({ userEmail: email }).toArray();
        return res.status(200).send(result);
      } catch (error) {
        console.error("Error fetching bookings:", error);
        return res.status(500).send({ message: "Failed to fetch bookings" });
      }
    });

    app.patch('/api/bookings/:id/cancel', verifyToken, async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).send({ message: "Invalid booking ID format" });
        }

        const filter = {
          _id: new ObjectId(id),
          userEmail: req.user.email,
          status: "Pending",
        };
        const updateDoc = {
          $set: { status: "Cancelled", cancelledAt: new Date() }
        };

        const result = await bookingsCollection.updateOne(filter, updateDoc);
        if (result.matchedCount === 0) {
          return res.status(404).send({
            message: "Only your own pending bookings can be cancelled",
          });
        }

        return res.status(200).send({ message: "Booking cancelled successfully", result });
      } catch (error) {
        console.error("Error cancelling booking:", error);
        return res.status(500).send({ message: "Failed to cancel booking" });
      }
    });

    app.get('/api/wishlist', verifyToken, async (req, res) => {
      try {
        const wishlist = await wishlistsCollection
          .find({ userEmail: req.user.email })
          .sort({ createdAt: -1 })
          .toArray();

        const studioIds = wishlist
          .map((item) => item.studioId)
          .filter((id) => ObjectId.isValid(id))
          .map((id) => new ObjectId(id));

        const studioList = studioIds.length
          ? await studiosCollection.find({ _id: { $in: studioIds } }).toArray()
          : [];

        return res.status(200).send({ items: wishlist, studios: studioList });
      } catch (error) {
        console.error("Error fetching wishlist:", error);
        return res.status(500).send({ message: "Failed to fetch wishlist" });
      }
    });

    // Toggle a studio in the signed-in user's MongoDB wishlist.
    app.post('/api/wishlist/:studioId', verifyToken, async (req, res) => {
      try {
        const { studioId } = req.params;
        if (!ObjectId.isValid(studioId)) {
          return res.status(400).send({ message: "Invalid studio ID format" });
        }

        const studio = await studiosCollection.findOne({
          _id: new ObjectId(studioId),
        });
        if (!studio) {
          return res.status(404).send({ message: "Studio not found in database" });
        }

        const existing = await wishlistsCollection.findOne({
          userEmail: req.user.email,
          studioId,
        });

        if (existing) {
          await wishlistsCollection.deleteOne({ _id: existing._id });
          return res.status(200).send({
            saved: false,
            message: "Removed from wishlist",
          });
        }

        await wishlistsCollection.insertOne({
          userEmail: req.user.email,
          studioId,
          createdAt: new Date(),
        });

        return res.status(201).send({
          saved: true,
          message: "Saved to wishlist",
        });
      } catch (error) {
        console.error("Error updating wishlist:", error);
        return res.status(500).send({ message: "Failed to update wishlist" });
      }
    });

    return app;
  } catch (error) {
    console.error("MongoDB connection error:", error);
    throw error;
  }
}

let startPromise;

function init() {
  if (!startPromise) {
    startPromise = run().catch((error) => {
      startPromise = null;
      throw error;
    });
  }
  return startPromise;
}

if (!process.env.VERCEL) {
  init()
    .then(() => {
      app.listen(port, () => {
        console.log(`StudioSpace server active on port ${port}`);
      });
    })
    .catch((error) => {
      console.error("Failed to start server:", error);
      process.exitCode = 1;
    });
}

export { app, init };
export default app;