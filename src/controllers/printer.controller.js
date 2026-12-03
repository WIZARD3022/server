const cups = require('../services/cups.service');
const printerService = require('../services/printer.service');
const config = require('../config/printer');
const PrintJob = require('../models').PrintJob;

const responseJob = job => ({ id: String(job._id), jobId: job.cupsJobId, status: job.status, originalName: job.originalName, size: job.size, options: job.options, createdAt: job.createdAt, updatedAt: job.updatedAt });
const canAccess = (req, job) => req.user.role === 'ADMIN' || String(job.userId) === String(req.user.id);
const notFound = () => { const e = new Error('Print job not found'); e.status = 404; return e; };

exports.print = async (req, res, next) => {
  try {
    const job = await printerService.submit(req.file, req.body, req.user);
    res.status(201).json({ success: true, data: responseJob(job) });
  } catch (error) { if (req.file) await printerService.clean(req.file.path); next(error); }
};
exports.status = async (req, res, next) => { try { res.json({ success: true, data: await cups.status() }); } catch (e) { next(e); } };
exports.options = async (req, res, next) => { try { res.json({ success: true, data: await cups.options() }); } catch (e) { next(e); } };
exports.queueStats = async (req, res, next) => {
  try {
    const activeJobs = await PrintJob.find({ status: { $in: ['pending', 'submitted', 'processing'] } }).lean();
    let totalPages = 0;
    activeJobs.forEach(job => {
      if (job.options && job.options.pages) {
        totalPages += (parseInt(job.options.pages) * (parseInt(job.options.copies) || 1));
      } else {
        totalPages += 10; // estimate if unknown
      }
    });
    res.json({ success: true, data: { activeJobsCount: activeJobs.length, totalPagesInQueue: totalPages } });
  } catch (e) { next(e); }
};

exports.listJobs = async (req, res, next) => {
  try {
    const filter = req.user.role === 'ADMIN' ? {} : { userId: req.user.id };
    const jobs = await PrintJob.find(filter).sort({ createdAt: -1 }).limit(config.maxJobs).lean();
    res.json({ success: true, data: jobs.map(responseJob) });
  } catch (e) { next(e); }
};
exports.getJob = async (req, res, next) => {
  try {
    const job = await PrintJob.findOne({ cupsJobId: req.params.jobId }).lean();
    if (!job || !canAccess(req, job)) throw (job ? Object.assign(new Error('Access denied'), { status: 403 }) : notFound());
    if (!['completed', 'cancelled', 'failed'].includes(job.status)) {
      const current = await cups.jobStatus(job.cupsJobId);
      if (current.status !== 'unknown' && current.status !== job.status) {
        await PrintJob.updateOne({ _id: job._id }, { $set: { status: current.status } });
        job.status = current.status;
      }
    }
    res.json({ success: true, data: responseJob(job) });
  } catch (e) { next(e); }
};
exports.cancelJob = async (req, res, next) => {
  try {
    const job = await PrintJob.findOne({ cupsJobId: req.params.jobId });
    if (!job || !canAccess(req, job)) throw (job ? Object.assign(new Error('Access denied'), { status: 403 }) : notFound());
    if (['completed', 'cancelled', 'failed'].includes(job.status)) { const e = new Error('Print job cannot be canceled in its current state'); e.status = 400; throw e; }
    await cups.cancel(job.cupsJobId);
    job.status = 'cancelled';
    await job.save();
    res.json({ success: true, data: responseJob(job.toObject()) });
  } catch (e) { next(e); }
};

exports.releaseVendingJob = async (req, res, next) => {
  try {
    const { otp, orderId } = req.body;

    if (!otp && !orderId) {
      return res.status(400).json({ success: false, message: 'OTP or Order ID is required' });
    }

    const db = require('../services/db.service');

    let where = {};
    if (otp) {
      where.vendingOtp = otp.toString().trim();
    } else if (orderId) {
      where.orderId = orderId;
      where.isVendingMachine = true;
    }

    const job = await db.printJob.findFirst({ where });

    if (!job) {
      return res.status(404).json({
        success: false,
        message: 'Invalid Vending Release OTP. Please check the 6-digit code on your order screen.'
      });
    }

    if (job.isVendingReleased) {
      return res.status(400).json({
        success: false,
        message: 'This print job has already been released and printed.'
      });
    }

    const updatedJob = await db.printJob.update({
      where: { id: job.id },
      data: {
        status: 'processing',
        isVendingReleased: true,
        vendingReleasedAt: new Date()
      }
    });

    if (job.orderId) {
      await db.order.update({
        where: { id: job.orderId },
        data: { status: 'PRINTING_IN_PROGRESS' }
      });
    }

    await db.notification.create({
      data: {
        userId: job.userId,
        title: 'Vending Print Started! 🖨️',
        message: `Your document "${job.uploadFilename || 'Print Job'}" has been released and is printing now on the Vending Machine!`,
        icon: 'printing'
      }
    });

    res.json({
      success: true,
      message: 'OTP Verified! Printing started automatically on the Vending Machine.',
      data: updatedJob
    });
  } catch (e) {
    next(e);
  }
};
